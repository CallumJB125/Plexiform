'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createProjectReader } = require('../project');
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-ide-edit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  execFileSync('/usr/bin/git', ['-C', root, 'init', '-q']);
  await fs.mkdir(path.join(root, 'src')); await fs.writeFile(path.join(root, 'src/code.js'), 'const before = 1;\n', { mode: 0o640 });
  const reader = createProjectReader(), project = await reader.snapshot(root), entry = project.files.find(f => f.path === 'src/code.js');
  return { root, reader, file: path.join(root, 'src/code.js'), opened: await reader.read(project.token, entry.id) };
}
test('saving writes only an opened file, preserves its mode, and requires the latest revision', async t => {
  const f = await fixture(t), d = f.opened;
  assert(d.editToken); assert.match(d.revision, /^[a-f0-9]{64}$/);
  const saved = await f.reader.save(d.editToken, d.revision, 'const after = 2;\n');
  assert.equal(await fs.readFile(f.file, 'utf8'), 'const after = 2;\n');
  assert.equal((await fs.stat(f.file)).mode & 0o777, 0o640);
  await assert.rejects(f.reader.save(d.editToken, d.revision, 'stale'), /changed on disk/);
  await f.reader.save(saved.editToken, saved.revision, ''); assert.equal(await fs.readFile(f.file, 'utf8'), '');
  await assert.rejects(f.reader.save('not-a-grant', saved.revision, 'outside'), /Reopen/);
  assert.equal(f.reader.release(saved.editToken), true);
  await assert.rejects(f.reader.save(saved.editToken, saved.revision, 'closed document'), /Reopen/);
});
test('another agent changing a file keeps its work and refuses the stale editor save', async t => {
  const f = await fixture(t); await fs.writeFile(f.file, 'agent changed this\n');
  await assert.rejects(f.reader.save(f.opened.editToken, f.opened.revision, 'my stale draft\n'), /draft is kept/);
  assert.equal(await fs.readFile(f.file, 'utf8'), 'agent changed this\n');
});
test('symlink replacement, parent symlink replacement, hard links and a cancelled selection cannot redirect a save', async t => {
  for (const mode of ['file-link', 'parent-link', 'hard-link', 'selection']) {
    const f = await fixture(t), outside = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-ide-outside-'));
    t.after(() => fs.rm(outside, { recursive: true, force: true }));
    await fs.writeFile(path.join(outside, 'code.js'), 'OUTSIDE');
    if (mode === 'file-link') { await fs.unlink(f.file); await fs.symlink(path.join(outside, 'code.js'), f.file); }
    if (mode === 'parent-link') { await fs.rename(path.join(f.root, 'src'), path.join(f.root, 'old-src')); await fs.symlink(outside, path.join(f.root, 'src')); }
    if (mode === 'hard-link') await fs.link(f.file, path.join(outside, 'linked'));
    await assert.rejects(f.reader.save(f.opened.editToken, f.opened.revision, 'WRONG', { keep: () => mode !== 'selection' }));
    assert.equal(await fs.readFile(path.join(outside, 'code.js'), 'utf8'), 'OUTSIDE');
    if (mode === 'selection' || mode === 'hard-link') assert.equal(await fs.readFile(f.file, 'utf8'), 'const before = 1;\n');
  }
});
test('oversized and binary editor values never modify the opened file', async t => {
  const f = await fixture(t);
  for (const content of ['x'.repeat(128 * 1024 + 1), 'a\0b', {}]) await assert.rejects(f.reader.save(f.opened.editToken, f.opened.revision, content), /Reopen/);
  assert.equal(await fs.readFile(f.file, 'utf8'), 'const before = 1;\n');
});
