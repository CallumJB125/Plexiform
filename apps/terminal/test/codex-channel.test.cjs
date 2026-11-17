'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { createCodexChannel } = require('../codex-channel');

class Transport extends EventEmitter {
  static instances = [];
  constructor(url) {
    super(); this.url = url; this.readyState = 0; this.sent = [];
    Transport.instances.push(this);
    queueMicrotask(() => { this.readyState = 1; this.emit('open'); });
  }
  send(raw) {
    const m = JSON.parse(raw); this.sent.push(m);
    if (!m.method || !Object.hasOwn(m, 'id') || this.hold === m.method) return;
    let result = {};
    if (m.method === 'thread/start') result = { model: 'installed', thread: { id: 'owned', turns: [] } };
    if (m.method === 'thread/resume') result = { model: 'installed', thread: { id: m.params.threadId, turns: this.history || [] } };
    if (m.method === 'turn/start') result = { turn: { id: 'turn-1', status: 'inProgress' } };
    queueMicrotask(() => this.reply(m.id, result));
  }
  reply(id, result) { this.emit('message', Buffer.from(JSON.stringify({ id, result }))); }
  event(method, params = {}, id) {
    this.emit('message', Buffer.from(JSON.stringify({ method, params: { threadId: 'owned', ...params }, ...(id === undefined ? {} : { id }) })));
  }
  close() { this.readyState = 3; this.emit('close'); }
}
async function fixture(t, threadId = null) {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.channel-test-'));
  fs.chmodSync(dir, 0o700);
  const socketPath = path.join(dir, 'rpc.sock');
  // No socket listeners: exercise filesystem validation against controlled stat data.
  fs.writeFileSync(socketPath, '');
  fs.chmodSync(socketPath, 0o600);
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', p => {
    const stat = lstat(p);
    if (p === socketPath) stat.isSocket = () => true;
    return stat;
  });
  const channel = createCodexChannel({ socketPath, threadId, WebSocketImpl: Transport });
  t.after(() => {
    channel.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await channel.connect();
  return { channel, ws: Transport.instances.at(-1), dir, socketPath };
}
test('private transport handshake, default provider and exact owned session', async t => {
  const { channel, ws, socketPath } = await fixture(t);
  assert.equal(ws.url, 'ws+unix://' + socketPath + ':/');
  assert.deepEqual(ws.sent.slice(0, 2).map(x => x.method), ['initialize', 'initialized']);
  await channel.open(process.cwd());
  assert.deepEqual(ws.sent.at(-1).params, { cwd: process.cwd(), sandbox: 'workspace-write', approvalPolicy: 'on-request', ephemeral: false });
  assert.equal(channel.snapshot().model, 'installed');
  await assert.rejects(channel.open(process.cwd()), /already owned/);
  ws.event('item/completed', { threadId: 'foreign', turnId: 'x', item: { id: 'bad', type: 'agentMessage', text: 'private' } });
  assert.equal(channel.snapshot().items.length, 0);
});
test('deltas, duplicate final replacement, rich items and no reasoning', async t => {
  const { channel, ws } = await fixture(t);
  await channel.open(process.cwd());
  await channel.send({ text: 'do work', requestId: 'one' });
  ws.event('item/agentMessage/delta', { turnId: 'turn-1', itemId: 'a', delta: 'hel' });
  ws.event('item/agentMessage/delta', { turnId: 'turn-1', itemId: 'a', delta: 'lo' });
  assert.equal(channel.snapshot().items[0].text, 'hello');
  const final = { turnId: 'turn-1', item: { id: 'a', type: 'agentMessage', text: 'final' } };
  ws.event('item/completed', final); ws.event('item/completed', final);
  ws.event('item/agentMessage/delta', { turnId: 'turn-1', itemId: 'a', delta: 'ignored' });
  ws.event('item/completed', { turnId: 'turn-1', item: { id: 'r', type: 'reasoning', content: ['secret'] } });
  for (const type of ['commandExecution', 'fileChange', 'collabAgentToolCall']) {
    ws.event('item/completed', { turnId: 'turn-1', item: { id: type, type, command: 'ls', changes: [{ path: 'a', diff: '+x' }] } });
  }
  ws.event('turn/plan/updated', { turnId: 'turn-1', plan: [{ step: 'Build', status: 'inProgress' }] });
  ws.event('turn/diff/updated', { turnId: 'turn-1', diff: '+x' });
  const s = channel.snapshot();
  assert.equal(s.items.length, 4); assert.equal(s.items[0].text, 'final');
  assert.equal(s.plan[0].step, 'Build'); assert.equal(s.diff, '+x');
  s.items[0].text = 'mutated'; assert.equal(channel.snapshot().items[0].text, 'final');
});
test('send dedupe, explicit steer, interrupt and current approvals only', async t => {
  const { channel, ws } = await fixture(t);
  await channel.open(process.cwd());
  const p = channel.send({ text: 'hello', requestId: 'one' });
  assert.equal(channel.send({ text: 'hello', requestId: 'one' }), p);
  await p;
  assert.throws(() => channel.send({ text: 'wrong', requestId: 'one' }), /already used/);
  assert.throws(() => channel.send({ text: 'busy', requestId: 'two' }), /Active turn/);
  await channel.send({ text: 'steer', requestId: 'two', expectedTurnId: 'turn-1' });
  assert.equal(ws.sent.at(-1).method, 'turn/steer');
  assert.throws(() => channel.interrupt({ turnId: 'wrong' }), /Exact/);
  await channel.interrupt({ turnId: 'turn-1' });
  const params = { turnId: 'turn-1', itemId: 'cmd', command: 'ls' };
  ws.event('item/commandExecution/requestApproval', params, 400);
  ws.event('item/commandExecution/requestApproval', params, 400);
  assert.equal(channel.snapshot().requests.length, 1);
  assert.throws(() => channel.answer({ requestId: 400, decision: 'acceptForSession' }), /Only current/);
  channel.answer({ requestId: 400, decision: 'accept' });
  assert.deepEqual(ws.sent.at(-1), { id: 400, result: { decision: 'accept' } });
  assert.throws(() => channel.answer({ requestId: 400, decision: 'accept' }), /not current/);
  ws.event('unknown/approval', params, 401);
  assert.equal(channel.snapshot().requests.at(-1).status, 'unsupported');
  assert.equal(ws.sent.at(-1).error.code, -32601);
  ws.event('item/fileChange/requestApproval', { ...params, threadId: 'foreign' }, 402);
  assert.equal(ws.sent.at(-1).error.code, -32602);
});
test('question answers and turn completion expire requests', async t => {
  const { channel, ws } = await fixture(t);
  await channel.open(process.cwd()); await channel.send({ text: 'x', requestId: 'one' });
  ws.event('item/tool/requestUserInput', { turnId: 'turn-1', questions: [{ id: 'q', question: 'Which?' }] }, 50);
  assert.throws(() => channel.answer({ requestId: 50, answers: {} }), /every question/);
  channel.answer({ requestId: 50, answers: { q: { answers: ['A'] } } });
  assert.deepEqual(ws.sent.at(-1).result, { answers: { q: { answers: ['A'] } } });
  ws.event('item/fileChange/requestApproval', { turnId: 'turn-1' }, 51);
  ws.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  assert.equal(channel.snapshot().turnId, null);
  assert.throws(() => channel.answer({ requestId: 51, decision: 'accept' }), /not current/);
});
test('resume hydrates only supplied thread and bounded history', async t => {
  const { channel, ws } = await fixture(t, 'owned');
  ws.history = [{ id: 'past', status: 'completed', items: [{ id: 'u', type: 'userMessage', content: [{ type: 'text', text: 'question' }] }] }];
  await channel.resume();
  assert.deepEqual(ws.sent.at(-1).params, { threadId: 'owned' });
  assert.equal(channel.snapshot().items[0].content[0].text, 'question');
});
test('lost acknowledgement is unknown, deduped and late reply reconciles', async t => {
  const { channel, ws } = await fixture(t);
  await channel.open(process.cwd()); ws.hold = 'turn/start';
  // Virtualize only the RPC timer, no model or external service.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = channel.send({ text: 'hello', requestId: 'once' });
  const sent = ws.sent.at(-1);
  t.mock.timers.tick(15001);
  assert.equal((await p).status, 'unknown');
  assert.throws(() => channel.send({ text: 'again', requestId: 'new' }), /reconcile/);
  assert.equal(channel.send({ text: 'hello', requestId: 'once' }), p);
  ws.reply(sent.id, { turn: { id: 'late', status: 'inProgress' } });
  assert.equal(channel.snapshot().turnId, 'late');
  assert.equal(ws.sent.filter(x => x.method === 'turn/start').length, 1);
});
test('invalid sockets, permissive parents and symlink paths rejected before transport', async t => {
  const { dir, socketPath } = await fixture(t);
  fs.writeFileSync(path.join(dir, 'regular'), '');
  const before = Transport.instances.length;
  for (const p of ['relative', path.join(dir, 'regular')]) {
    await assert.rejects(createCodexChannel({ socketPath: p, WebSocketImpl: Transport }).connect());
  }
  fs.symlinkSync(socketPath, path.join(dir, 'alias'));
  await assert.rejects(createCodexChannel({ socketPath: path.join(dir, 'alias'), WebSocketImpl: Transport }).connect());
  fs.chmodSync(dir, 0o755);
  await assert.rejects(createCodexChannel({ socketPath, WebSocketImpl: Transport }).connect());
  fs.chmodSync(dir, 0o700);
  assert.equal(Transport.instances.length, before);
});
test('completion wins over late send acknowledgement and duplicate started events', async t => {
  const { channel, ws } = await fixture(t);
  await channel.open(process.cwd()); ws.hold = 'turn/start';
  const promise = channel.send({ text: 'hello', requestId: 'late' });
  const id = ws.sent.at(-1).id;
  ws.event('turn/started', { turn: { id: 'done', status: 'inProgress' } });
  ws.event('turn/completed', { turn: { id: 'done', status: 'completed' } });
  ws.reply(id, { turn: { id: 'done', status: 'inProgress' } });
  await promise;
  ws.event('turn/started', { turn: { id: 'done', status: 'inProgress' } });
  assert.equal(channel.snapshot().turnId, null);
});
test('socket inode rechecked after websocket opens', async t => {
  const { socketPath } = await fixture(t);
  class Replaced extends Transport {
    constructor(url) {
      super(url);
      fs.unlinkSync(socketPath);
      fs.writeFileSync(socketPath, '');
      fs.chmodSync(socketPath, 0o600);
    }
  }
  await assert.rejects(createCodexChannel({ socketPath, WebSocketImpl: Replaced }).connect(), /changed/);
});
