'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
const { execFileSync } = require('node:child_process');
const { scopeForFolder } = require('../project-scope');
const { createProjectReader } = require('../project');
const { gitInfo } = require('../metadata');
test('project identity joins subfolders and symlinks but separates same-name checkouts and worktrees', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-project-scope-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (cwd, args) => execFileSync('/usr/bin/git', ['-C', cwd, ...args], { env: { PATH: '/usr/bin:/bin', HOME: dir, GIT_CONFIG_NOSYSTEM: '1' } });
  const first = path.join(dir, 'one', 'project'), second = path.join(dir, 'two', 'project');
  for (const folder of [first, second]) {
    await fs.mkdir(path.join(folder, 'src'), { recursive: true }); git(folder, ['init', '-q']);
    git(folder, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture']);
  }
  const alias = path.join(dir, 'alias'); await fs.symlink(first, alias);
  const worktree = path.join(dir, 'worktree'); git(first, ['worktree', 'add', '-qb', 'other', worktree]);
  const scope = await scopeForFolder(first);
  assert.match(scope, /^[a-f0-9]{64}$/); assert(!scope.includes(dir));
  assert.equal(await scopeForFolder(path.join(first, 'src')), scope);
  assert.equal(await scopeForFolder(alias), scope);
  assert.notEqual(await scopeForFolder(second), scope);
  assert.notEqual(await scopeForFolder(worktree), scope);
  assert.equal((await createProjectReader().snapshot(first)).scope, scope);
  assert.equal((await gitInfo(first)).projectScope, scope);
  assert.equal(await scopeForFolder(dir), null);
  assert.equal(await scopeForFolder('relative'), null);
});
