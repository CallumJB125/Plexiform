'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { mapTabs, associateTabs, parseProcessSnapshot, readProcessSnapshot } = require('../tab-association');
const NOW = Date.parse('2026-11-17T10:20:00Z'), start = Date.parse('2026-11-17T10:00:00Z');
const tab = (over = {}) => ({ sessionId: 'keeper-shell', kind: 'shell', pid: 101, tty: '/dev/ttys004', startedAt: new Date(start).toISOString(), state: 'running', ...over });
const row = (over = {}) => ({ id: 'observed-claude', provider: 'claude', pid: 104, age_ms: 10 * 60 * 1000, hostApp: 'Plexiform Terminal', ...over });
const processes = () => new Map([[101, { pid: 101, ppid: 10, tty: '/dev/ttys004', startedAt: start }], [102, { pid: 102, ppid: 101, tty: '/dev/ttys004', startedAt: start + 1000 }], [104, { pid: 104, ppid: 102, tty: '/dev/ttys004', startedAt: start + 2000 }]]);
test('shell-launched Claude links to the exact owning keeper tab through ancestors', () => {
  const rows = [row()], tabs = [tab(), tab({ sessionId: 'same-folder-other-tab', pid: 201, tty: '/dev/ttys005' })];
  assert.deepEqual([...mapTabs(rows, tabs, processes(), { now: NOW })], [['observed-claude', 'keeper-shell']]);
  assert.equal(rows[0].tabId, undefined, 'helper does not mutate rows or create control authority');
});
test('direct provider tabs and minutes-old waiting questions keep their valid association', () => {
  assert.equal(mapTabs([row({ pid: 101 })], [tab({ kind: 'claude' })], processes(), { now: NOW }).get('observed-claude'), 'keeper-shell');
  assert.equal(mapTabs([row({ age_ms: 17 * 60 * 1000 })], [tab()], processes(), { now: NOW }).size, 1);
});
test('reused provider/root PIDs, conflicting tty and exited tabs never associate', () => {
  for (const change of ['provider-start', 'root-start', 'provider-tty', 'root-tty', 'exited', 'missing']) {
    const snapshot = processes(), tabs = [tab()];
    if (change === 'provider-start') snapshot.get(104).startedAt = NOW;
    if (change === 'root-start') snapshot.get(101).startedAt = start - 10000;
    if (change === 'provider-tty') snapshot.get(104).tty = '/dev/ttys005';
    if (change === 'root-tty') snapshot.get(101).tty = '/dev/ttys005';
    if (change === 'exited') tabs[0].state = 'exited';
    if (change === 'missing') snapshot.delete(104);
    assert.equal(mapTabs([row()], tabs, snapshot, { now: NOW }).size, 0, change);
  }
});
test('unrelated same-folder processes, remote rows, wrong hosts and duplicate identities never match', () => {
  for (const input of [row({ pid: 999 }), row({ remote: true }), row({ device: 'remote' }), row({ key: 'claude|remote:one' }), row({ hostApp: 'iTerm2' })]) assert.equal(mapTabs([input], [tab()], processes(), { now: NOW }).size, 0);
  assert.equal(mapTabs([row(), row({ id: 'old-session-same-pid' })], [tab()], processes(), { now: NOW }).size, 0);
  assert.equal(mapTabs([row()], [tab(), tab({ sessionId: 'other' })], processes(), { now: NOW }).size, 0);
});
test('cycles, excessive depth, missing snapshots and bad metadata remain unlinked', () => {
  const snapshot = processes(); snapshot.get(102).ppid = 104;
  assert.equal(mapTabs([row()], [tab()], snapshot, { now: NOW }).size, 0);
  assert.equal(mapTabs([row({ age_ms: null })], [tab()], processes(), { now: NOW }).size, 0);
  assert.equal(mapTabs([row()], [tab()], null, { now: NOW }).size, 0);
  for (let i = 104; i < 135; i++) snapshot.set(i, { pid: i, ppid: i + 1, tty: null, startedAt: start });
  snapshot.set(135, { pid: 135, ppid: 101, tty: null, startedAt: start });
  assert.equal(mapTabs([row()], [tab()], snapshot, { now: NOW }).size, 0);
});
test('two distinct live providers in one shell stay separate rather than hiding a row', () => {
  const snapshot = processes(); snapshot.set(106, { pid: 106, ppid: 101, tty: '/dev/ttys004', startedAt: start + 3000 });
  const rows = [row(), row({ id: 'observed-codex', provider: 'codex', pid: 106 })];
  assert.equal(mapTabs(rows, [tab()], snapshot, { now: NOW }).size, 0);
});
test('process reader uses one bounded fixed metadata-only command and fails closed', async () => {
  let calls = 0;
  const parsed = await readProcessSnapshot({ run(file, args, opts, done) { calls++; assert.equal(file, '/bin/ps'); assert.deepEqual(args, ['-axo', 'pid=,ppid=,tty=,lstart=']); assert.equal(opts.timeout, 800); assert.equal(opts.env.LC_ALL, 'C'); assert.equal(opts.env.TZ, 'UTC'); done(null, '101 10 ttys004 Tue Nov 17 10:00:00 2026\n'); } });
  assert.equal(calls, 1); assert.equal(parsed.get(101).tty, '/dev/ttys004'); assert.equal(parsed.get(101).startedAt, start);
  assert.equal(parseProcessSnapshot('101 10 ?? malformed\n'), null);
  assert.equal(parseProcessSnapshot('x'.repeat(800000)), null);
  assert.equal(await readProcessSnapshot({ run() { throw Error('unavailable'); } }), null);
});
test('asynchronous helper tolerates snapshot failures and exposes only row-to-tab ids', async () => {
  assert.deepEqual([...await associateTabs([row()], [tab()], { readProcesses: async () => processes(), now: () => NOW })], [['observed-claude', 'keeper-shell']]);
  assert.equal((await associateTabs([row()], [tab()], { readProcesses: async () => { throw Error('unavailable'); } })).size, 0);
});
