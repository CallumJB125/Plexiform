'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createProjectReader, MAX_BYTES } = require('../project');
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-project-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = args => execFileSync('/usr/bin/git', ['-C', dir, ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', HOME: dir } });
  git(['init', '-q']); git(['config', 'user.name', 'Fixture']); git(['config', 'user.email', 'fixture@example.invalid']);
  await fs.writeFile(path.join(dir, 'one.txt'), 'original\n'); git(['add', '--', 'one.txt']); git(['commit', '-qm', 'Fixture']);
  return { dir, git };
}
test('project snapshots and file IDs stay in one checkout; staged and working changes are separate', async t => {
  const { dir, git } = await fixture(t), reader = createProjectReader();
  await fs.writeFile(path.join(dir, 'one.txt'), 'staged\n'); git(['add', '--', 'one.txt']);
  await fs.writeFile(path.join(dir, 'one.txt'), 'working\n');
  const project = await reader.snapshot(dir), item = project.files.find(f => f.path === 'one.txt');
  assert(item); assert.equal(item.state, 'MM'); assert.equal(project.changed, 1); assert.equal(project.totalFiles, 1);
  const file = await reader.read(project.token, item.id);
  assert.equal(file.content, 'working\n'); assert.match(file.diff, /STAGED CHANGES[\s\S]*\+staged/); assert.match(file.diff, /WORKING CHANGES[\s\S]*\+working/);
  const other = await fixture(t), another = await reader.snapshot(other.dir);
  await assert.rejects(reader.read(another.token, item.id), /Refresh/);
  await assert.rejects(reader.read(project.token, '../one.txt'), /Refresh/);
});
test('symlinks, binary and large files do not leak a text preview; deleted files retain their diff', async t => {
  const { dir } = await fixture(t), reader = createProjectReader();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-outside-test-')); t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, 'secret'), 'OUTSIDE_MARKER');
  await fs.symlink(path.join(outside, 'secret'), path.join(dir, 'linked'));
  await fs.writeFile(path.join(dir, 'binary'), Buffer.from([0, 1, 2])); await fs.writeFile(path.join(dir, 'large'), 'a'.repeat(MAX_BYTES + 1));
  await fs.unlink(path.join(dir, 'one.txt'));
  const project = await reader.snapshot(dir);
  for (const name of ['linked', 'binary', 'large']) {
    const file = await reader.read(project.token, project.files.find(f => f.path === name).id);
    assert.equal(file.content, null); assert.equal(file.diff, null); assert(!JSON.stringify(file).includes('OUTSIDE_MARKER'));
  }
  const deleted = await reader.read(project.token, project.files.find(f => f.path === 'one.txt').id);
  assert.equal(deleted.content, null); assert.match(deleted.diff, /-original/);
});
test('file names are literal and inspection never runs configured diff drivers or filesystem monitors', async t => {
  const { dir, git } = await fixture(t), reader = createProjectReader();
  const marker = path.join(dir, 'SHOULD_NOT_EXIST');
  await fs.writeFile(path.join(dir, '.gitattributes'), '*.txt diff=custom\n');
  git(['config', 'diff.custom.command', '/usr/bin/touch ' + marker]); git(['config', 'core.fsmonitor', '/usr/bin/touch ' + marker]);
  await fs.writeFile(path.join(dir, 'one.txt'), 'changed\n');
  await fs.writeFile(path.join(dir, ':(glob)*.txt'), 'literal-name\n');
  const project = await reader.snapshot(dir);
  const named = project.files.find(f => f.path === ':(glob)*.txt'); assert(named);
  assert.equal((await reader.read(project.token, named.id)).content, 'literal-name\n');
  const changed = await reader.read(project.token, project.files.find(f => f.path === 'one.txt').id); assert.match(changed.diff, /\+changed/);
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
});
test('expired file grants and non-repository folders fail closed', async t => {
  const { dir } = await fixture(t); let now = 1000;
  const reader = createProjectReader({ now: () => now }), project = await reader.snapshot(dir);
  now += 6 * 60 * 1000; await assert.rejects(reader.read(project.token, project.files[0].id), /Refresh/);
  await assert.rejects(reader.snapshot(os.tmpdir()), /Project information/);
});
test('search covers files beyond the preview cap and prioritises real changes', async t => {
  const { dir, git } = await fixture(t), reader = createProjectReader();
  await Promise.all(Array.from({ length: 805 }, (_, i) => fs.writeFile(path.join(dir, `file-${String(i).padStart(4, '0')}.js`), 'fixture\n')));
  await fs.writeFile(path.join(dir, 'z-changed.js'), 'before\n');
  git(['add', '.']); git(['commit', '-qm', 'large fixture']);
  await fs.writeFile(path.join(dir, 'z-changed.js'), 'after\n');
  const first = await reader.snapshot(dir);
  assert.equal(first.files.length, 800); assert.equal(first.totalFiles, 807); assert.equal(first.limited, true);
  assert.equal(first.files[0].path, 'z-changed.js');
  assert(!first.files.some(f => f.path === 'file-0804.js'));
  const found = await reader.snapshot(dir, { query: 'FILE-0804' });
  assert.equal(found.matchingFiles, 1); assert.equal(found.totalFiles, 807); assert.equal(found.limited, false);
  assert.equal(found.files[0].path, 'file-0804.js');
  assert.equal((await reader.read(found.token, found.files[0].id)).content, 'fixture\n');
  await assert.rejects(reader.snapshot(dir, { query: 'a'.repeat(201) }), /200 characters/);
  await assert.rejects(reader.snapshot(dir, { query: {} }), /200 characters/);
});
