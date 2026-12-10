import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { chmod, link, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { closeSync, openSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createCenterLedger, isInitializedCenterLedger, openCenterLedger, type Registration } from '../../src/center/ledger.ts'
import { openCenterManagement } from '../../src/center/sources.ts'
import { createDiagnostics } from '../../src/diagnostics.ts'
import { tryAcquireRoleLock } from '../../src/state/lock.ts'
import { removeSqliteRebuildTemps, replaceSqliteDatabase, sqliteSidecars } from '../../src/state/preview-rebuild.ts'
import { applyLedgerRetention } from '../../src/state/retention.ts'
import { readStateJson, writeStateJson } from '../../src/state/store.ts'

const id = 'a0000000-0000-4000-8000-000000000001'
const revision = 'a0000000-0000-4000-8000-000000000002'
const active = 'a0000000-0000-4000-8000-000000000003'
const paused = 'a0000000-0000-4000-8000-000000000004'
const digest = 'a'.repeat(64)
const pausedDigest = 'b'.repeat(64)
const timeZone = 'America/New_York'
const seenAt = '2026-12-07T04:00:00Z'

// The table definitions are taken from v1.0.0 and the version 7 preview.
function legacySql(version: 6 | 7) {
  return `BEGIN;
    CREATE TABLE center_meta (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      id TEXT NOT NULL, manage_revision TEXT NOT NULL, time_zone TEXT NOT NULL
    ) STRICT;
    CREATE TABLE sources (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL, revision TEXT NOT NULL,
      phase TEXT NOT NULL DEFAULT 'backfill', cursor TEXT NOT NULL DEFAULT 'start', has_more INTEGER NOT NULL DEFAULT 0,
      active_generation INTEGER, write_generation INTEGER NOT NULL DEFAULT 1,
      last_seen_at TEXT, last_synced_at TEXT, last_page_at TEXT, recovery_reason TEXT,
      missing_rows INTEGER, gap_from TEXT, gap_to TEXT, report_digest TEXT UNIQUE,
      receipt_revision TEXT, receipt TEXT, runtime_snapshot TEXT${version === 7 ? ', activity_snapshot TEXT' : ''}
    ) STRICT;
    CREATE TABLE usage_buckets (
      source_id TEXT NOT NULL REFERENCES sources(id), generation INTEGER NOT NULL,
      bucket_key TEXT NOT NULL, time_ms INTEGER NOT NULL, ${version === 6 ? 'origin TEXT NOT NULL,' : ''}
      agent TEXT NOT NULL, ${version === 6 ? 'provider TEXT NOT NULL,' : ''}
      model TEXT NOT NULL, totals TEXT NOT NULL, session_totals TEXT NOT NULL,
      PRIMARY KEY (source_id, generation, bucket_key)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX usage_by_time ON usage_buckets (source_id, generation, time_ms);
    CREATE TABLE session_summaries (
      source_id TEXT NOT NULL REFERENCES sources(id), generation INTEGER NOT NULL,
      session_key TEXT NOT NULL, agent TEXT NOT NULL, first_hour INTEGER NOT NULL,
      last_hour INTEGER NOT NULL, models TEXT NOT NULL, totals TEXT NOT NULL,
      PRIMARY KEY (source_id, generation, session_key)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX session_by_time ON session_summaries (source_id, generation, last_hour DESC);
    INSERT INTO center_meta VALUES (1, '${id}', '${revision}', '${timeZone}');
    INSERT INTO sources (id, name, enabled, revision, phase, cursor, active_generation, write_generation, report_digest) VALUES
      ('local', '本机示例', ${Number(version === 7)}, '${revision}', 'sync', 'fixture-live', 1, 1, NULL),
      ('${active}', '启用设备', 1, '${revision}', 'sync', 'fixture-live', 3, 3, '${digest}'),
      ('${paused}', '暂停设备', 0, '${revision}', 'rebuilding', 'fixture-partial', 1, 2, '${pausedDigest}');
    UPDATE sources SET last_seen_at = '${seenAt}', last_synced_at = '${seenAt}', last_page_at = '${seenAt}',
      receipt_revision = '${revision}', receipt = '{}', runtime_snapshot = '{}', missing_rows = 2;
    ${version === 7 ? "UPDATE sources SET activity_snapshot = '{}';" : ''}
    INSERT INTO usage_buckets VALUES ('${active}', 3, 'old-bucket', 1765080000000,
      ${version === 6 ? "'gateway'," : ''} 'codex', ${version === 6 ? "'fixture-provider'," : ''} 'gpt-5.2', '{}', '{}');
    INSERT INTO session_summaries VALUES ('${active}', 3, 'old-session', 'codex', 1765080000000, 1765080000000, '[]', '{}');
    PRAGMA user_version = ${version};
    COMMIT;`
}

function makeFile(path: string) {
  closeSync(openSync(path, 'wx', 0o600))
}

function makeLegacy(path: string, version: 6 | 7) {
  makeFile(path)
  const db = new Database(path, { create: false })
  db.exec(legacySql(version))
  return db
}

async function scratch(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mpu-preview-rebuild-'))
  try { await run(directory) }
  finally { await rm(directory, { recursive: true, force: true, maxRetries: 3 }) }
}

async function held(directory: string, run: () => Promise<void>) {
  const lock = await tryAcquireRoleLock(directory)
  expect(lock).toBeDefined()
  try { await run() } finally { lock?.release() }
}

function state(registrations: Registration[] = []) {
  return { id, revision, initialized: registrations.length === 0, registrations }
}

async function manage(management: Awaited<ReturnType<typeof openCenterManagement>>, body?: object) {
  const response = await management.manage(new Request('http://127.0.0.1/api/sources', body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined))
  return { status: response.status, body: await response.json() }
}

test.each([6, 7] as const)('rebuilds initialized center v%i once while preserving enrollment', async version => {
  await scratch(async directory => held(directory, async () => {
    const path = join(directory, 'center.sqlite')
    makeLegacy(path, version).close(true)
    const abandoned = join(directory, `.center.sqlite.${crypto.randomUUID()}.tmp-wal`)
    makeFile(abandoned)
    if (version === 6) await writeStateJson(directory, 'center-state.json', state())
    expect(isInitializedCenterLedger(path)).toBe(true)
    const management = await openCenterManagement(directory, null, () => {}, Date.now, timeZone)
    const ledger = management.currentLedger()
    expect(ledger).toBeDefined()
    try {
      expect(management.ledgerIssue()).toBeNull()
      expect(ledger!.centerId).toBe(id)
      expect(ledger!.managementSnapshot().revision).not.toBe(revision)
      expect(ledger!.authenticate(digest)).toBe(active)
      expect(ledger!.authenticate(pausedDigest)).toBe(paused)
      expect(ledger!.getSources()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'local', name: '本机示例', enabled: version === 7, credentialConfigured: false }),
        expect.objectContaining({ id: active, name: '启用设备', enabled: true, credentialConfigured: true }),
        expect.objectContaining({ id: paused, name: '暂停设备', enabled: false, credentialConfigured: true }),
      ]))
      for (const [sourceId, generation, phase] of [
        ['local', 2, version === 7 ? 'backfill' : 'paused'], [active, 4, 'backfill'], [paused, 3, 'paused'],
      ] as const) {
        expect(ledger!.checkpoint(sourceId)).toMatchObject({ centerId: id, timeZone, sourceId, cursor: 'start', generation,
          phase, receiptRevision: null, lastSyncedAt: null })
        expect(ledger!.checkpoint(sourceId).revision).not.toBe(revision)
        expect(ledger!.getSources().find(source => source.id === sourceId)).toMatchObject({ activeGeneration: null,
          gap: null, lastSeenAt: null, lastPageAt: null, runtime: null, activity: null })
      }
      expect(ledger!.db.query('SELECT * FROM usage_buckets').all()).toEqual([])
      expect(ledger!.db.query('SELECT * FROM session_summaries').all()).toEqual([])
      expect(ledger!.db.query('PRAGMA user_version').get()).toEqual({ user_version: 9 })
      expect(ledger!.db.query('SELECT * FROM __drizzle_migrations').all()).toHaveLength(2)
      expect(await readStateJson(directory, 'center-state.json')).toMatchObject({ id, initialized: true, registrations: [] })
      expect(await Bun.file(abandoned).exists()).toBe(false)
      const description = JSON.stringify((await manage(management)).body)
      expect(description).not.toContain(digest)
      expect(description).not.toContain(pausedDigest)
      const checkpoint = ledger!.checkpoint(active)
      const receipt = ledger!.commit({ sourceId: active, revision: checkpoint.revision, nextCursor: 'replayed',
        hasMore: false, upserts: [], removals: [] })
      ledger!.db.close(true)
      const reopened = openCenterLedger(path, timeZone, state())
      try { expect(reopened.checkpoint(active)).toEqual(receipt.checkpoint) }
      finally { reopened.db.close(true) }
    } finally { ledger?.db.close(true) }
  }))
})

test('recovers a completed first creation with the pending enrollment state', async () => {
  await scratch(async directory => held(directory, async () => {
    const path = join(directory, 'center.sqlite')
    makeLegacy(path, 7).close(true)
    const pending = state([
      { id: active, name: '启用设备', enabled: true, digest, seenAt },
      { id: paused, name: '暂停设备', enabled: false, digest: pausedDigest, seenAt },
    ])
    await writeStateJson(directory, 'center-state.json', pending)
    // The replacement completed before the host persisted the initialized state.
    openCenterLedger(path, timeZone, pending).db.close(true)
    expect(await readStateJson(directory, 'center-state.json')).toEqual(pending)
    const management = await openCenterManagement(directory, null, () => {}, Date.now, timeZone)
    try {
      expect(management.currentLedger()?.centerId).toBe(id)
      expect(await readStateJson(directory, 'center-state.json')).toMatchObject({ id, initialized: true, registrations: [] })
    } finally { management.currentLedger()?.db.close(true) }
  }))
})

test.each([
  { label: 'higher version', sql: 'PRAGMA user_version = 10', issue: 'ledger_version_unsupported' },
  { label: 'wrong legacy shape', sql: 'PRAGMA user_version = 6', issue: 'ledger_version_unsupported' },
  { label: 'missing migration journal', sql: 'PRAGMA user_version = 8', issue: 'ledger_version_unsupported' },
  { label: 'missing local device', sql: "DELETE FROM sources WHERE id = 'local'", issue: 'ledger_invalid' },
  { label: 'local credential', sql: "UPDATE sources SET report_digest = 'invalid' WHERE id = 'local'", issue: 'ledger_invalid' },
  { label: 'missing remote credential', sql: `UPDATE sources SET report_digest = NULL WHERE id = '${active}'`, issue: 'ledger_invalid' },
  { label: 'orphaned history', sql: "UPDATE usage_buckets SET source_id = 'missing'", issue: 'ledger_invalid' },
])('rejects $label and leaves the existing ledger intact', async ({ sql, issue }) => {
  await scratch(async directory => held(directory, async () => {
    const path = join(directory, 'center.sqlite')
    const db = makeLegacy(path, 7)
    db.exec(sql)
    db.close(true)
    const before = await Bun.file(path).arrayBuffer()
    expect(isInitializedCenterLedger(path)).toBe(false)
    const management = await openCenterManagement(directory, null, () => {}, Date.now, timeZone)
    expect(management.ledgerIssue()).toBe(issue)
    expect(management.currentLedger()).toBeUndefined()
    const snapshot = (await manage(management)).body
    expect((await manage(management, { action: 'prepare_create', revision: snapshot.revision, id: 'local' })).status).toBe(409)
    expect(await readStateJson(directory, 'center-state.json')).toBeUndefined()
    expect(await Bun.file(path).arrayBuffer()).toEqual(before)
  }))
})

test.each([
  { saved: { ...state(), id: crypto.randomUUID() }, zone: timeZone, issue: 'ledger_identity_mismatch' },
  { saved: state([{ id: active, name: '启用设备', enabled: true, digest: 'c'.repeat(64), seenAt },
    { id: paused, name: '暂停设备', enabled: false, digest: pausedDigest, seenAt }]),
    zone: timeZone, issue: 'ledger_identity_mismatch' },
  { saved: state(), zone: 'UTC', issue: 'ledger_timezone_mismatch' },
])('checks $issue before rebuilding or modifying state', async ({ saved, zone, issue }) => {
  await scratch(async directory => held(directory, async () => {
    const path = join(directory, 'center.sqlite')
    makeLegacy(path, 7).close(true)
    await writeStateJson(directory, 'center-state.json', saved)
    const before = await Bun.file(path).arrayBuffer()
    const management = await openCenterManagement(directory, null, () => {}, Date.now, zone)
    expect(management.ledgerIssue()).toBe(issue)
    expect(management.currentLedger()).toBeUndefined()
    expect(await Bun.file(path).arrayBuffer()).toEqual(before)
    expect(await readStateJson(directory, 'center-state.json')).toEqual(saved)
  }))
})

test('requires administrator confirmation after an interrupted initial creation', async () => {
  await scratch(async directory => held(directory, async () => {
    const path = join(directory, 'center.sqlite')
    const abandoned = join(directory, `.center.sqlite.${crypto.randomUUID()}.tmp`)
    makeFile(abandoned)
    const orphan = join(directory, '.u-c.tmp-wal')
    makeFile(orphan)
    const management = await openCenterManagement(directory, null, () => {})
    try {
      const initial = (await manage(management)).body
      expect(initial).toMatchObject({ ledger: 'absent', ledgerIssue: null })
      expect(await Bun.file(abandoned).exists()).toBe(false)
      expect(await Bun.file(orphan).exists()).toBe(false)
      const prepared = await manage(management, { action: 'prepare_create', revision: initial.revision, id: 'local' })
      expect(prepared.status).toBe(200)
      expect(await Bun.file(path).exists()).toBe(false)
      expect((await manage(management, { action: 'confirm_create', revision: initial.revision, id: 'local',
        confirmation: prepared.body.confirmation })).status).toBe(200)
      expect(management.currentLedger()?.checkpoint('local').cursor).toBe('start')
    } finally { management.currentLedger()?.db.close(true) }
  }))
})

test('refuses protected database path violations and corrupt database contents', async () => {
  await scratch(async directory => held(directory, async () => {
    const path = join(directory, 'center.sqlite')
    makeLegacy(path, 7).close(true)
    const other = join(directory, 'fixture.sqlite')
    makeFile(other)
    await link(other, path + '-wal')
    const before = await Bun.file(path).arrayBuffer()
    expect(() => openCenterLedger(path, timeZone)).toThrow('ledger_file_unprotected')
    expect(await Bun.file(path).arrayBuffer()).toEqual(before)
    if (process.platform !== 'win32') {
      const insecure = join(directory, 'insecure.sqlite')
      makeLegacy(insecure, 7).close(true)
      const sidecar = insecure + '-journal'
      makeFile(sidecar)
      await chmod(sidecar, 0o644)
      expect(() => openCenterLedger(insecure, timeZone)).toThrow('ledger_file_unprotected')
      expect(await Bun.file(insecure).exists()).toBe(true)
      expect(await Bun.file(sidecar).exists()).toBe(true)
    }
    const corrupt = join(directory, 'corrupt.sqlite')
    await Bun.write(corrupt, 'invalid sqlite fixture')
    await chmod(corrupt, 0o600)
    expect(() => openCenterLedger(corrupt)).toThrow('ledger_invalid')
    expect(await Bun.file(corrupt).text()).toBe('invalid sqlite fixture')
  }))
})

test('closes outstanding SQLite statements and preserves the previous database when a build fails', async () => {
  await scratch(async directory => held(directory, async () => {
    const path = join(directory, 'replace.sqlite')
    replaceSqliteDatabase(path, next => next.exec('CREATE TABLE values_fixture (value INTEGER); INSERT INTO values_fixture VALUES (1);'))
    expect(() => replaceSqliteDatabase(path, next => {
      next.exec('CREATE TABLE values_fixture (value INTEGER); INSERT INTO values_fixture VALUES (2);')
      throw new Error('fixture_build_interrupted')
    })).toThrow('fixture_build_interrupted')
    let read: ReturnType<Database['prepare']> | undefined
    let write: ReturnType<Database['prepare']> | undefined
    replaceSqliteDatabase(path, (next, previous) => {
      read = previous!.prepare('SELECT value FROM values_fixture')
      expect(read.get()).toEqual({ value: 1 })
      next.exec('CREATE TABLE values_fixture (value INTEGER)')
      write = next.prepare('INSERT INTO values_fixture VALUES (?)')
      write.run(3)
    })
    expect(() => read!.get()).toThrow()
    expect(() => write!.run(4)).toThrow()
    const result = new Database(path, { create: false })
    try { expect(result.query('SELECT value FROM values_fixture').all()).toEqual([{ value: 3 }]) }
    finally { result.close(true) }
    expect((await readdir(directory)).filter(name => name.startsWith('.'))).toEqual([])
  }))
})

test.each([
  { name: `summary-${id}-${active}.sqlite`, length: 219 },
  { name: 'center.sqlite', length: 247 },
  { name: 'local-summary.sqlite', length: 247 },
])('switches $name on a long path with room for SQLite sidecars', async ({ name, length }) => {
  await scratch(async root => held(root, async () => {
    const directory = join(root, 'a'.repeat(length - join(root, name).length - 1))
    await mkdir(directory, { mode: 0o700 })
    const path = join(directory, name)
    expect(path.length).toBe(length)
    makeFile(path)
    const original = new Database(path, { create: false })
    try { original.exec('CREATE TABLE fixture (value INTEGER); INSERT INTO fixture VALUES (1);') }
    finally { original.close(true) }
    makeFile(join(directory, `.${name}.${crypto.randomUUID()}.tmp`))

    replaceSqliteDatabase(path, (next, previous) => {
      expect(previous!.query('SELECT value FROM fixture').get()).toEqual({ value: 1 })
      const temporary = next.query<{ file: string }, []>('PRAGMA database_list').get()!.file
      expect(temporary.length).toBeLessThanOrEqual(path.length)
      expect(next.query('PRAGMA journal_mode = WAL').get()).toEqual({ journal_mode: 'wal' })
      next.exec('CREATE TABLE fixture (value INTEGER); INSERT INTO fixture VALUES (2);')
    })
    const result = new Database(path, { create: false })
    try { expect(result.query('SELECT value FROM fixture').get()).toEqual({ value: 2 }) }
    finally { result.close(true) }
    expect(await readdir(directory)).toEqual([name])
  }))
})

test('scopes rebuild cleanup to one source database and its temporary sidecars', async () => {
  await scratch(async directory => held(directory, async () => {
    const paths = [active, paused].map(source => join(directory, `summary-${id}-${source}.sqlite`))
    const residuals = paths.map(path => {
      let temporary = ''
      replaceSqliteDatabase(path, next => {
        temporary = next.query<{ file: string }, []>('PRAGMA database_list').get()!.file
        next.exec('CREATE TABLE fixture (value INTEGER);')
      })
      const legacy = join(directory, `.${basename(path)}.${crypto.randomUUID()}.tmp`)
      const files = [temporary, legacy].flatMap(file => ['', ...sqliteSidecars].map(suffix => file + suffix))
      for (const file of files) makeFile(file)
      return { temporary, files }
    })
    for (const path of [residuals[0].temporary + '.backup', residuals[0].temporary + '-wal.extra',
      paths[1] + '-wal', join(directory, 'unrelated.tmp')]) makeFile(path)
    const before = await readdir(directory)
    removeSqliteRebuildTemps(paths[0])
    const removed = residuals[0].files.map(file => basename(file))
    expect((await readdir(directory)).sort()).toEqual(before.filter(name => !removed.includes(name)).sort())
  }))
})

async function interrupt(directory: string, script: string) {
  const child = Bun.spawn([process.execPath, '-e', script, directory], { stdout: 'pipe', stderr: 'inherit' })
  try {
    const reader = child.stdout.getReader()
    try {
      const result = await reader.read()
      expect(new TextDecoder().decode(result.value).trim()).toBe('ready')
    } finally { reader.releaseLock() }
  } finally { child.kill(); await child.exited }
}

test('rebuilds a legacy ledger whose initialized metadata is committed in an interrupted WAL', async () => {
  await scratch(async directory => {
    const path = join(directory, 'center.sqlite')
    makeFile(path)
    const lockModule = new URL('../../src/state/lock.ts', import.meta.url).href
    await interrupt(directory, `import { Database } from 'bun:sqlite'; import { join } from 'node:path';
      import { tryAcquireRoleLock } from ${JSON.stringify(lockModule)};
      const lock = await tryAcquireRoleLock(process.argv[1]); if (!lock) process.exit(1);
      const db = new Database(join(process.argv[1], 'center.sqlite'), { create: false });
      db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA synchronous = FULL;');
      db.exec(${JSON.stringify(legacySql(7))}); console.log('ready'); await Bun.sleep(60_000);`)
    expect(await Bun.file(path + '-wal').exists()).toBe(true)
    await held(directory, async () => {
      const ledger = openCenterLedger(path, timeZone)
      try {
        expect(ledger.centerId).toBe(id)
        expect(ledger.authenticate(digest)).toBe(active)
        expect(ledger.checkpoint(active).cursor).toBe('start')
      } finally { ledger.db.close(true) }
      expect(await Bun.file(path + '-wal').exists()).toBe(false)
      expect(await Bun.file(path + '-shm').exists()).toBe(false)
    })
  })
})

test('retries an interrupted temporary-file build using the still-committed old database', async () => {
  await scratch(async directory => {
    const path = join(directory, 'center.sqlite')
    makeLegacy(path, 6).close(true)
    const before = await Bun.file(path).arrayBuffer()
    const lockModule = new URL('../../src/state/lock.ts', import.meta.url).href
    const rebuildModule = new URL('../../src/state/preview-rebuild.ts', import.meta.url).href
    await interrupt(directory, `import { join } from 'node:path'; import { tryAcquireRoleLock } from ${JSON.stringify(lockModule)};
      import { replaceSqliteDatabase } from ${JSON.stringify(rebuildModule)};
      const lock = await tryAcquireRoleLock(process.argv[1]); if (!lock) process.exit(1);
      replaceSqliteDatabase(join(process.argv[1], 'center.sqlite'), next => {
        next.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE unfinished (value INTEGER); INSERT INTO unfinished VALUES (1);');
        console.log('ready'); Bun.sleepSync(60_000);
      });`)
    const abandoned = (await readdir(directory)).filter(name => name.startsWith('.u-'))
    const temporary = abandoned.find(name => name.endsWith('.tmp'))!
    expect(abandoned.sort()).toEqual([temporary, temporary + '-shm', temporary + '-wal'].sort())
    expect(await Bun.file(path).arrayBuffer()).toEqual(before)
    await held(directory, async () => {
      const ledger = openCenterLedger(path, timeZone)
      try { expect(ledger.centerId).toBe(id) }
      finally { ledger.db.close(true) }
      expect((await readdir(directory)).filter(name => name.startsWith('.'))).toEqual([])
    })
  })
})

test('recovers an interrupted rollback journal before reading the previous database', async () => {
  await scratch(async directory => {
    const path = join(directory, 'replace.sqlite')
    replaceSqliteDatabase(path, db => {
      db.exec('CREATE TABLE fixture (value TEXT);')
      const insert = db.prepare('INSERT INTO fixture VALUES (?)')
      db.transaction(() => { for (let i = 0; i < 48; i++) insert.run('a'.repeat(4096)) })()
    })
    const lockModule = new URL('../../src/state/lock.ts', import.meta.url).href
    await interrupt(directory, `import { Database } from 'bun:sqlite'; import { join } from 'node:path';
      import { tryAcquireRoleLock } from ${JSON.stringify(lockModule)};
      const lock = await tryAcquireRoleLock(process.argv[1]); if (!lock) process.exit(1);
      const db = new Database(join(process.argv[1], 'replace.sqlite'), { create: false });
      db.exec('PRAGMA journal_mode = DELETE; PRAGMA cache_size = 1; PRAGMA synchronous = FULL; BEGIN IMMEDIATE;');
      db.run('UPDATE fixture SET value = ?', ['b'.repeat(4096)]); console.log('ready'); await Bun.sleep(60_000);`)
    expect(await Bun.file(path + '-journal').exists()).toBe(true)
    await held(directory, async () => {
      replaceSqliteDatabase(path, (next, previous) => {
        expect(previous!.query("SELECT count(*) AS count FROM fixture WHERE substr(value,1,1) = 'a'").get()).toEqual({ count: 48 })
        next.exec('CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES (\'complete\');')
      })
      expect(await Bun.file(path + '-journal').exists()).toBe(false)
      const db = new Database(path, { create: false })
      try { expect(db.query('SELECT value FROM fixture').get()).toEqual({ value: 'complete' }) }
      finally { db.close(true) }
    })
  })
})

test('retention recognizes initialized legacy and current ledgers and cleans both rebuild file families', async () => {
  await scratch(async directory => held(directory, async () => {
    const push = join(directory, 'push')
    await mkdir(push, { mode: 0o700 })
    const path = join(push, 'center.sqlite')
    makeLegacy(path, 6).close(true)
    const temporary = ['center.sqlite', 'local-summary.sqlite'].map(name => join(push, `.${name}.${crypto.randomUUID()}.tmp`))
    temporary.push(join(push, '.u-c.tmp'), join(push, '.u-l.tmp'))
    for (const file of temporary) { makeFile(file); makeFile(file + '-wal') }
    const unrelated = join(push, 'fixture.sqlite')
    makeFile(unrelated)
    const diagnostics = createDiagnostics(crypto.randomUUID(), 'source')
    let now = Date.now()
    await applyLedgerRetention(directory, 'source', crypto.randomUUID(), diagnostics, () => now)
    expect(diagnostics.getStatus().cleanupState).toBe('scheduled')
    now += 7 * 86_400_000
    await applyLedgerRetention(directory, 'source', crypto.randomUUID(), diagnostics, () => now)
    expect(diagnostics.getStatus().cleanupState).toBe('deleted')
    expect(await readdir(push)).toEqual(['fixture.sqlite'])
    const current = createCenterLedger(path)
    current.db.close(true)
    expect(isInitializedCenterLedger(path)).toBe(true)
  }))
})

test('retention preserves a current ledger whose migration journal cannot be verified', async () => {
  await scratch(async directory => held(directory, async () => {
    const push = join(directory, 'push')
    await mkdir(push, { mode: 0o700 })
    const path = join(push, 'center.sqlite')
    const current = createCenterLedger(path)
    current.db.exec("UPDATE __drizzle_migrations SET hash = 'invalid'")
    current.db.close(true)
    const before = await Bun.file(path).arrayBuffer()
    expect(isInitializedCenterLedger(path)).toBe(false)
    expect(() => openCenterLedger(path)).toThrow('ledger_version_unsupported')
    const diagnostics = createDiagnostics(crypto.randomUUID(), 'source')
    await applyLedgerRetention(directory, 'source', crypto.randomUUID(), diagnostics)
    expect(await readStateJson(directory, 'center-cleanup.json')).toBeUndefined()
    expect(await Bun.file(path).arrayBuffer()).toEqual(before)
  }))
})

test('retention preserves an initialized ledger with a different saved center identity', async () => {
  await scratch(async directory => held(directory, async () => {
    const push = join(directory, 'push')
    await mkdir(push, { mode: 0o700 })
    const path = join(push, 'center.sqlite')
    makeLegacy(path, 7).close(true)
    await writeStateJson(push, 'center-state.json', { ...state(), id: crypto.randomUUID() })
    const diagnostics = createDiagnostics(crypto.randomUUID(), 'source')
    await applyLedgerRetention(directory, 'source', crypto.randomUUID(), diagnostics)
    expect(await readStateJson(directory, 'center-cleanup.json')).toBeUndefined()
    expect(await Bun.file(path).exists()).toBe(true)
  }))
})
