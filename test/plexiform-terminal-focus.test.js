'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Focus = require('../src/focus');
const { createJumper } = require('../src/focus/jump');
const Adapter = require('../src/focus/plexiform-terminal');
const Client = require('../src/keeper-protocol/focus-client');
const UUID = '11111111-2222-4333-8444-555555555555';
const TAB = { sessionId: UUID, tty: '/dev/ttys004', pid: 101, state: 'running', startedAt: '2026-11-17T10:00:00Z' };
const session = () => ({ sessionId: 'provider-session', source: 'claude', hostApp: 'Plexiform Terminal', claudePid: 102, updatedAt: '2026-11-17T10:01:00Z', terminal: { tty: TAB.tty, env: { TERM_PROGRAM: 'PlexiformTerminal' } } });
test('recorded host wins over inherited TERM_PROGRAM; only a missing host uses the marker', () => {
  assert.equal(Adapter.canHandle(session(), { platform: 'darwin' }), true);
  assert.equal(Adapter.canHandle({ ...session(), hostApp: 'Visual Studio Code' }, { platform: 'darwin' }), false);
  assert.equal(Adapter.canHandle({ ...session(), hostApp: null }, { platform: 'darwin' }), true);
});
function fixture({ tuple = TAB, hello, reveal, exec, cancelled } = {}) {
  const calls = [];
  const ctx = { platform: 'darwin', remaining: () => 7000, isCancelled: cancelled,
    exec: exec || (async () => ({ ok: true, stdout: '101\n' })),
    keeperFocusConnect: () => ({ close() { calls.push(['close']); }, async call(op, args) {
      calls.push([op, args]);
      if (op === 'hello') return hello || { welcome: { role: 'control', caps: ['focus-receipt-v1'] } };
      if (op === 'byTty') return tuple;
      if (op === 'reveal') return reveal ? reveal(args) : { sessionId: UUID, shown: true };
      throw Error('Unexpected operation');
    } }),
  };
  return { ctx, calls };
}
test('exact focus matches tty and provider ancestry, then waits for driver shown receipt', async () => {
  const f = fixture(); const result = await Focus.focusSession(session(), f.ctx);
  assert.deepEqual(result, { adapter: 'plexiform-terminal', app: 'Plexiform Terminal', ok: true, exact: true });
  assert.deepEqual(f.calls.filter(c => c[0] !== 'close').map(c => c[0]), ['hello', 'byTty', 'reveal']);
  assert.deepEqual(f.calls.find(c => c[0] === 'reveal')[1], { sessionId: UUID, tty: TAB.tty, pid: TAB.pid, startedAt: TAB.startedAt });
});
test('recycled tty, stale hook, wrong process, ended tab and missing identity never reveal', async () => {
  for (const change of ['tty', 'stale', 'process', 'ended', 'missing']) {
    const s = session(), tuple = { ...TAB };
    if (change === 'tty') tuple.tty = '/dev/ttys005';
    if (change === 'stale') s.updatedAt = '2026-11-16T10:00:00Z';
    if (change === 'ended') tuple.state = 'exited';
    if (change === 'missing') delete s.terminal.tty;
    const f = fixture({ tuple, exec: change === 'process' ? async () => ({ ok: true, stdout: '1\n' }) : undefined });
    const result = await Adapter.focus(s, f.ctx);
    assert.equal(result.ok, false, change);
    assert.equal(f.calls.some(c => c[0] === 'reveal'), false, change);
  }
});
test('old keeper, wrong receipt or superseded selection cannot report exact focus', async () => {
  for (const options of [{ hello: { welcome: { role: 'driver', caps: ['focus-receipt-v1'] } } }, { hello: { welcome: { role: 'control', caps: [] } } }, { reveal: () => ({ sessionId: UUID, shown: false }) }, { reveal: () => ({ sessionId: 'another', shown: true }) }, { cancelled: () => true }]) {
    const f = fixture(options); assert.equal((await Adapter.focus(session(), f.ctx)).ok, false);
  }
});
test('a verified live tab with no driver reopens only installed Terminal then requires shown', async () => {
  let attempts = 0; const execs = [];
  const f = fixture({ reveal: () => { if (++attempts === 1) throw Object.assign(Error('No driver'), { code: 'TERMINAL_DIDNT_START' }); return { sessionId: UUID, shown: true }; }, exec: async (file, args) => { execs.push([file, args]); return { ok: true, stdout: '101\n' }; } });
  f.ctx.terminalPresence = async () => ({ app: { path: '/Applications/Plexiform Terminal.app' } });
  assert.equal((await Adapter.focus(session(), f.ctx)).exact, true);
  assert.deepEqual(execs.find(e => e[0] === '/usr/bin/open'), ['/usr/bin/open', ['-a', '/Applications/Plexiform Terminal.app']]);
});
test('jump surfaces the exact stale failure; tmux and remote sessions never use own-terminal focus', async () => {
  const f = fixture({ tuple: { ...TAB, state: 'exited' } });
  const jump = createJumper({ platform: 'darwin', localHost: 'Mac', explainer: {}, activate: () => { throw Error('No guessed activation'); }, focus: (s, over) => Focus.focusSession(s, { ...f.ctx, ...over }) });
  assert.match((await jump(session())).cant, /no longer attached/);
  assert.equal(await jump({ ...session(), remote: true }), null);
  const before = f.calls.length;
  await Focus.focusSession({ ...session(), terminal: { ...session().terminal, env: { TMUX_PANE: '%4' } } }, { ...f.ctx, which: () => null });
  assert.equal(f.calls.length, before);
});
test('control transport authenticates native peer, handles fragmented replies and refuses PTY methods', async () => {
  const socket = new EventEmitter(), sent = []; socket.destroy = () => socket.emit('close');
  socket.write = bytes => {
    const m = JSON.parse(bytes.subarray(5)); sent.push(m);
    const body = Buffer.from(JSON.stringify({ v: 1, re: m.id, ok: true, sessionId: UUID, shown: true }));
    const frame = Buffer.alloc(5 + body.length); frame.writeUInt32BE(body.length + 1); frame[4] = 1; body.copy(frame, 5);
    queueMicrotask(() => { socket.emit('data', frame.subarray(0, 4)); socket.emit('data', frame.subarray(4)); });
  };
  const checks = [];
  const client = Client.connect({ native: { connectVerified: (...args) => { checks.push(args); return 17; } }, socket: '/fixture/k1-b2.sock', makeSocket: fd => { assert.equal(fd, 17); return socket; } });
  assert.equal((await client.call('reveal', { sessionId: UUID })).shown, true);
  await assert.rejects(client.call('spawn')); await assert.rejects(client.call('attach')); await assert.rejects(client.call('signal'));
  assert.deepEqual(checks, [['/fixture/k1-b2.sock', false, '', 2]]); assert.equal(sent.length, 1); client.close();
});
