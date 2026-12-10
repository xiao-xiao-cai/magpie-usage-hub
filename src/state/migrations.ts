import type { Database } from 'bun:sqlite'
import { fileURLToPath } from 'node:url'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'
import { readMigrationFiles, type MigrationMeta } from 'drizzle-orm/migrator'

function migrateStore(db: Database, store: 'center' | 'aggregate', baselineVersion: number, verifyOnly = false) {
  const config = { migrationsFolder: fileURLToPath(new URL(`./migrations/${store}`, import.meta.url)) }
  let migrations: MigrationMeta[]
  try {
    migrations = readMigrationFiles(config)
  } catch {
    throw new Error('migration_files_invalid')
  }
  if (!migrations.length || migrations.some((migration, index) => !Number.isSafeInteger(migration.folderMillis)
    || (index > 0 && migration.folderMillis <= migrations[index - 1].folderMillis))) {
    throw new Error('migration_files_invalid')
  }

  // Schema version changes are standalone PRAGMA statements separated by a statement breakpoint.
  let version = 0
  const versions = migrations.map(migration => {
    for (const statement of migration.sql) {
      const assignment = /^\s*PRAGMA\s+user_version\s*=\s*(\d+)\s*;?\s*$/i.exec(statement)
      if (assignment) version = Number(assignment[1])
    }
    return version
  })
  if (versions[0] !== baselineVersion) throw new Error('migration_files_invalid')

  const versionError = store === 'center' ? 'ledger_version_unsupported' : 'aggregate_version_unsupported'
  using userVersion = db.prepare<{ user_version: number }, []>('PRAGMA user_version')
  using historyTable = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = '__drizzle_migrations'")
  using appliedMigrations = historyTable.get()
    ? db.prepare<{ hash: string; created_at: number }, []>('SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at')
    : undefined
  using existingTables = db.prepare("SELECT name FROM sqlite_schema WHERE tbl_name <> '__drizzle_migrations' LIMIT 1")
  const currentVersion = userVersion.get()?.user_version
  const history = appliedMigrations?.all() ?? []
  if (history.some((entry, index) => entry.created_at !== migrations[index]?.folderMillis || entry.hash !== migrations[index]?.hash)
    || currentVersion !== (versions[history.length - 1] ?? 0)
    || (!history.length && existingTables.get())) {
    throw new Error(versionError)
  }
  if (verifyOnly) return

  // Drizzle 0.45.4 leaves its uncached prepared statements open, delaying ordinary Bun database closure.
  const statements: ReturnType<Database['prepare']>[] = []
  const client = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') return (...args: Parameters<Database['prepare']>) => {
        const statement = target.prepare(...args)
        statements.push(statement)
        return statement
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  try {
    migrate(drizzle({ client }), config)
  } catch {
    throw new Error('migration_failed')
  } finally {
    for (const statement of statements) statement.finalize()
  }
}

export function migrateCenter(db: Database, verifyOnly = false): void {
  migrateStore(db, 'center', 8, verifyOnly)
}

export function migrateAggregate(db: Database): void {
  migrateStore(db, 'aggregate', 2)
}
