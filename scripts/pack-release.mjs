import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractReleaseNotes } from './release-notes.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(root, 'dist/release');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const { name, version, description, keywords, repository, type, exports, magpie, dependencies } = manifest;
assert.equal(name, 'magpie-usage-hub');
assert.match(version, /^\d+\.\d+\.\d+$/);
assert.equal(repository.url, 'git+https://github.com/xiao-xiao-cai/magpie-usage-hub.git');
const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
const notes = extractReleaseNotes(changelog, version);

function runtimeFiles(directory, extension) {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    assert(!entry.name.startsWith('.'), `Unexpected runtime path: ${path}`);
    if (path === 'src/state/migrations') return [];
    if (entry.isDirectory()) return runtimeFiles(path, extension);
    assert(entry.isFile() && extension.test(path), `Unexpected runtime file: ${path}`);
    return path;
  });
}

function migrationFiles(directory) {
  const journal = `${directory}/meta/_journal.json`;
  const { entries } = JSON.parse(readFileSync(join(root, journal), 'utf8'));
  assert(entries.length, `Empty migration journal: ${journal}`);
  return [journal, ...entries.map(({ tag }) => {
    assert.match(tag, /^[^/\\]+$/);
    return `${directory}/${tag}.sql`;
  })];
}

const files = [
  'CHANGELOG.md',
  'LICENSE',
  'README.md',
  'README.zh-CN.md',
  'server.ts',
  ...runtimeFiles('src', /(?<!\.d)\.ts$/),
  ...migrationFiles('src/state/migrations/center'),
  ...migrationFiles('src/state/migrations/aggregate'),
  ...runtimeFiles('page', /\.(css|html|js)$/),
  ...runtimeFiles('ui', /\.(css|html|js)$|^ui\/dashboard\/icons\/[^/]+\.(svg|png)$/),
].sort();
assert(files.includes(exports['./server'].replace(/^\.\//, '')), 'Missing server export');
assert(files.includes(magpie.page.file), 'Missing Magpie page');
assert(files.includes('ui/index.html'), 'Missing dashboard entry');
for (const file of ['README.md', 'README.zh-CN.md']) {
  assert(!/(?:docs\/|\.agents\/|AGENTS\.md)/.test(readFileSync(join(root, file), 'utf8')),
    `${file} references internal files`);
}

const npm = process.env.npm_execpath;
assert(npm, 'Run this script with npm run pack:release');
const temp = realpathSync(tmpdir());
const stage = mkdtempSync(join(temp, 'magpie-usage-hub-pack-'));
try {
  for (const path of files) {
    const destination = join(stage, path);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(root, path), destination);
  }
  writeFileSync(join(stage, 'package.json'), `${JSON.stringify({
    name, version, description, keywords, repository, license: 'MIT', type, exports, magpie, dependencies,
  }, null, 2)}\n`);
  const npmPack = (...args) => JSON.parse(execFileSync(process.execPath,
    [npm, 'pack', '--ignore-scripts', '--json', ...args], { cwd: stage, encoding: 'utf8' }))[0];
  const expected = [...files, 'package.json'].sort();
  assert.deepEqual(npmPack('--dry-run').files.map(({ path }) => path).sort(), expected);
  mkdirSync(output, { recursive: true });
  const packed = npmPack('--pack-destination', output);
  assert.deepEqual(packed.files.map(({ path }) => path).sort(), expected);
  const checksum = createHash('sha256').update(readFileSync(join(output, packed.filename))).digest('hex');
  writeFileSync(join(output, 'files.txt'), `${expected.join('\n')}\n`);
  writeFileSync(join(output, 'SHA256SUMS'), `${checksum}  ${packed.filename}\n`);
  writeFileSync(join(output, 'release-notes.md'), notes);
  console.log(`${packed.filename} (${expected.length} files) ${checksum}`);
} finally {
  assert.equal(dirname(realpathSync(stage)), temp);
  rmSync(stage, { recursive: true, force: true });
}
