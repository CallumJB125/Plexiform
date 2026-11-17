'use strict';

// Protocol: Codex app-server v2 (installed CLI generate-json-schema).
// Each instance owns one explicitly created/resumed thread; never discover threads.
const fs = require('node:fs');
const path = require('node:path');
const MAX_ITEMS = 500;
const MAX_TEXT = 32768;
const TIMEOUT = 15000;
const copy = value => JSON.parse(JSON.stringify(value));
function bounded(value, depth = 0) {
  if (typeof value === 'string') return value.slice(0, MAX_TEXT);
  if (depth > 6) return null;
  if (Array.isArray(value)) return value.slice(0, 100).map(v => bounded(v, depth + 1));
  if (value && typeof value === 'object') {
    const result = {};
    for (const [k, v] of Object.entries(value).slice(0, 60)) {
      if (!/reasoning|encrypted|raw/i.test(k) && !['__proto__', 'constructor', 'prototype'].includes(k)) result[k] = bounded(v, depth + 1);
    }
    return result;
  }
  return value;
}
function verifySocket(socketPath) {
  if (!path.isAbsolute(socketPath) || socketPath.includes(':')) throw Error('Invalid private socket path');
  const parent = path.dirname(socketPath);
  const p = fs.lstatSync(parent);
  const s = fs.lstatSync(socketPath);
  const uid = process.getuid();
  if (!p.isDirectory() || p.uid !== uid || (p.mode & 0o077) ||
      !s.isSocket() || s.uid !== uid || (s.mode & 0o077) ||
      fs.realpathSync(parent) !== parent || fs.realpathSync(socketPath) !== socketPath) {
    throw Error('Socket and parent must be private, canonical and same-user');
  }
  return () => {
    const p2 = fs.lstatSync(parent), s2 = fs.lstatSync(socketPath);
    if (p2.dev !== p.dev || p2.ino !== p.ino || s2.dev !== s.dev || s2.ino !== s.ino ||
        p2.mode !== p.mode || s2.mode !== s.mode || p2.uid !== uid || s2.uid !== uid) {
      throw Error('Private socket changed during connection');
    }
  };
}

function createCodexChannel({ socketPath, threadId = null, WebSocketImpl, onChange = () => {} }) {
  let ws, connection = 'disconnected', status = 'idle', turnId = null, model = null;
  let revision = 0, serial = 0, connecting, operation = false, uncertain = false;
  let entries = new Map(), requests = new Map(), plan = [], diff = '';
  const pending = new Map(), sends = new Map(), completedTurns = new Set();
  let generation = 0;
  const changed = () => { revision++; try { onChange(snapshot()); } catch {} };
  function snapshot() {
    return copy({ threadId, connection, status, turnId, items: [...entries.values()],
      plan, diff, requests: [...requests.values()], revision, model });
  }
  function wire(message) {
    if (!ws || ws.readyState !== 1) throw Error('Channel not connected');
    ws.send(JSON.stringify(message));
  }
  function rpc(method, params, apply = () => {}) {
    if (pending.size >= 100) return Promise.reject(Error('Too many pending requests'));
    return new Promise((resolve, reject) => {
      const id = ++serial;
      const record = { resolve, reject, apply, generation, timer: null };
      record.timer = setTimeout(() => {
        record.timer = null;
        uncertain = true;
        status = 'unknown';
        resolve({ status: 'unknown', requestId: id });
        changed(); // Keep record: a late acknowledgement reconciles, never resend.
      }, TIMEOUT);
      pending.set(id, record);
      try { wire({ id, method, params }); }
      catch (error) { clearTimeout(record.timer); pending.delete(id); reject(error); }
    });
  }
  function item(item, idTurn, final = false) {
    if (!item || typeof item.id !== 'string' || /reasoning/i.test(item.type || '')) return;
    const old = entries.get(item.id);
    if (old?.complete && !final) return;
    entries.set(item.id, { ...bounded(item), turnId: idTurn, complete: final });
    while (entries.size > MAX_ITEMS) entries.delete(entries.keys().next().value);
  }
  function hydrate(result, expected) {
    if (!result?.thread?.id || (expected && result.thread.id !== expected)) throw Error('Thread identity mismatch');
    threadId = result.thread.id;
    model = result.model || model;
    entries.clear(); requests.clear(); plan = []; diff = ''; turnId = null; status = 'idle';
    for (const turn of (result.thread.turns || []).slice(-100)) {
      for (const entry of turn.items || []) item(entry, turn.id, turn.status !== 'inProgress');
      if (turn.status === 'inProgress') { turnId = turn.id; status = 'inProgress'; }
    }
    uncertain = false;
  }
  function receive(raw) {
    let message;
    try { if (raw.length > 2 * 1024 * 1024) return; message = JSON.parse(raw.toString()); } catch { return; }
    if (!message.method && Object.hasOwn(message, 'id')) {
      const p = pending.get(message.id);
      if (!p) return;
      pending.delete(message.id); clearTimeout(p.timer);
      if (message.error) { p.reject(Error(message.error.message || 'RPC failed')); }
      else {
        try { if (p.generation === generation) p.apply(message.result); p.resolve(message.result); }
        catch (error) { p.reject(error); status = 'error'; }
      }
      changed(); return;
    }
    const p = message.params || {};
    if (!threadId || p.threadId !== threadId) {
      if (Object.hasOwn(message, 'id')) wire({ id: message.id, error: { code: -32602, message: 'Thread not owned by channel' } });
      return;
    }
    if (Object.hasOwn(message, 'id')) {
      if (requests.has(message.id)) return;
      const supported = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/tool/requestUserInput'].includes(message.method);
      const current = p.turnId && p.turnId === turnId;
      const request = { ...bounded(p), requestId: message.id, method: message.method,
        status: supported && current ? 'pending' : 'unsupported' };
      requests.set(message.id, request);
      while (requests.size > 100) requests.delete(requests.keys().next().value);
      if (request.status === 'unsupported') wire({ id: message.id, error: { code: -32601, message: 'Unsupported or stale request' } });
      changed(); return;
    }
    const method = message.method;
    if (method === 'turn/started') {
      if (completedTurns.has(p.turn.id)) return;
      turnId = p.turn.id; status = p.turn.status || 'inProgress'; uncertain = false;
    } else if (method === 'turn/completed') {
      if (p.turn.id !== turnId) return;
      completedTurns.add(p.turn.id);
      while (completedTurns.size > 500) completedTurns.delete(completedTurns.values().next().value);
      status = p.turn.status; turnId = null; uncertain = false;
      for (const r of requests.values()) if (r.status === 'pending') r.status = 'expired';
      if (p.turn.error) item({ id: 'error:' + p.turn.id, type: 'error', ...bounded(p.turn.error) }, p.turn.id, true);
    } else if (method === 'thread/status/changed') {
      status = p.status?.type || p.status;
    } else if (method === 'serverRequest/resolved') {
      if (requests.has(p.requestId)) requests.get(p.requestId).status = 'resolved';
    } else if (p.turnId && turnId && p.turnId !== turnId) {
      return;
    } else if (method === 'item/started' || method === 'item/completed') {
      item(p.item, p.turnId, method === 'item/completed');
    } else if (['item/agentMessage/delta', 'item/commandExecution/outputDelta', 'item/plan/delta'].includes(method)) {
      const type = method.includes('agentMessage') ? 'agentMessage' : method.includes('commandExecution') ? 'commandExecution' : 'plan';
      const old = entries.get(p.itemId);
      if (old?.complete) return;
      const field = type === 'commandExecution' ? 'aggregatedOutput' : 'text';
      item({ ...(old || { id: p.itemId, type }), [field]: ((old?.[field] || '') + (p.delta || '')).slice(0, MAX_TEXT) }, p.turnId);
    } else if (method === 'turn/plan/updated') {
      plan = bounded(p.plan);
    } else if (method === 'turn/diff/updated') {
      diff = String(p.diff || '').slice(0, MAX_TEXT);
    } else if (method === 'error') {
      item({ id: 'error:' + (++serial), type: 'error', ...bounded(p.error) }, p.turnId, true);
    } else return;
    changed();
  }
  async function connect() {
    if (connection === 'connected') return snapshot();
    if (connecting) return connecting;
    connecting = (async () => {
      const recheck = verifySocket(socketPath);
      const WS = WebSocketImpl || require('ws');
      connection = 'connecting'; changed();
      ws = new WS('ws+unix://' + socketPath + ':/', { maxPayload: 2 * 1024 * 1024 });
      const transport = ws;
      ws.on('message', raw => { if (ws === transport) receive(raw); });
      ws.on('error', () => { if (ws !== transport) return; connection = 'error'; changed(); });
      ws.on('close', () => {
        if (ws !== transport) return;
        connection = 'disconnected';
        for (const r of requests.values()) if (r.status === 'pending') r.status = 'expired';
        for (const p of pending.values()) {
          clearTimeout(p.timer); p.resolve({ status: 'unknown' });
        }
        if (pending.size) { uncertain = true; status = 'unknown'; }
        pending.clear();
        changed();
      });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { ws.close(); reject(Error('Connection timeout')); }, TIMEOUT);
        ws.once('open', () => { clearTimeout(timer); try { recheck(); resolve(); } catch (e) { ws.close(); reject(e); } });
        ws.once('error', e => { clearTimeout(timer); reject(e); });
      });
      const result = await rpc('initialize', { clientInfo: { name: 'plexiform_terminal', title: 'Plexiform Terminal', version: '0.5.0' } });
      if (result?.status === 'unknown') throw Error('Initialize acknowledgement unknown');
      wire({ method: 'initialized' });
      connection = 'connected'; changed();
      return snapshot();
    })();
    try { return await connecting; }
    catch (e) { connection = 'error'; ws?.close(); changed(); throw e; }
    finally { connecting = null; }
  }
  function ready() { if (connection !== 'connected') throw Error('Connect first'); }
  async function open(cwd) {
    ready();
    if (threadId || operation || uncertain) throw Error('Thread already owned or open unresolved');
    if (!path.isAbsolute(cwd)) throw Error('Absolute cwd required');
    operation = true;
    try { return await rpc('thread/start', { cwd, sandbox: 'workspace-write', approvalPolicy: 'on-request', ephemeral: false }, r => hydrate(r)); }
    finally { operation = false; }
  }
  async function resume() {
    ready();
    if (!threadId || operation) throw Error('Exact owned thread required');
    generation++;
    operation = true;
    try { return await rpc('thread/resume', { threadId }, r => hydrate(r, threadId)); }
    finally { operation = false; }
  }
  function send({ text, requestId, expectedTurnId } = {}) {
    ready();
    if (typeof requestId !== 'string' || !requestId || typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw Error('Bounded text and requestId required');
    const signature = JSON.stringify([text, expectedTurnId]);
    if (sends.has(requestId)) {
      if (sends.get(requestId).signature !== signature) throw Error('requestId already used');
      return sends.get(requestId).promise;
    }
    if (sends.size >= 1000) throw Error('Request ledger full; create another channel');
    if (!threadId || operation || uncertain) throw Error('Thread not ready; reconcile with resume');
    if (expectedTurnId ? expectedTurnId !== turnId : !!turnId) throw Error('Active turn requires exact expectedTurnId');
    operation = true;
    const params = { threadId, input: [{ type: 'text', text }], clientUserMessageId: requestId };
    if (expectedTurnId) params.expectedTurnId = expectedTurnId;
    const promise = rpc(expectedTurnId ? 'turn/steer' : 'turn/start', params, result => {
      if (result?.turn && !completedTurns.has(result.turn.id)) { turnId = result.turn.id; status = result.turn.status || 'inProgress'; }
      uncertain = false;
    }).finally(() => { operation = false; });
    sends.set(requestId, { signature, promise });
    return promise;
  }
  function interrupt({ turnId: target } = {}) {
    ready();
    if (!target || target !== turnId) throw Error('Exact active turn required');
    return rpc('turn/interrupt', { threadId, turnId: target });
  }
  function answer({ requestId, decision, answers } = {}) {
    ready();
    const r = requests.get(requestId);
    if (!r || r.status !== 'pending' || r.turnId !== turnId) throw Error('Request not current');
    let result;
    if (r.method === 'item/tool/requestUserInput') {
      if (!answers || typeof answers !== 'object' || Array.isArray(answers)) throw Error('Question answers required');
      const output = {};
      const questions = r.questions || [];
      if (Object.keys(answers).length !== questions.length) throw Error('Answer every question exactly once');
      for (const q of questions) {
        const a = answers[q.id];
        if (!a || !Array.isArray(a.answers) || !a.answers.length || a.answers.some(x => typeof x !== 'string' || x.length > MAX_TEXT)) throw Error('Invalid question answer');
        Object.defineProperty(output, q.id, { value: { answers: a.answers.slice(0, 100) }, enumerable: true });
      }
      result = { answers: output };
    } else {
      if (!['accept', 'decline', 'cancel'].includes(decision)) throw Error('Only current accept/decline/cancel supported');
      result = { decision };
    }
    wire({ id: requestId, result });
    r.status = 'answered'; changed();
    return { status: 'answered' };
  }
  function close() {
    generation++;
    ws?.close();
    for (const p of pending.values()) { clearTimeout(p.timer); p.resolve({ status: 'unknown' }); }
    pending.clear(); connection = 'disconnected'; changed();
  }
  return { connect, open, resume, snapshot, send, interrupt, answer, close };
}
module.exports = { createCodexChannel };
