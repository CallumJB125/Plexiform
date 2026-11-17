'use strict';
// Focus-only client. The native peer check authenticates Keeper from the
// connected socket's audit token; no provider input or PTY methods exist here.
const net = require('node:net'); // privacy-flow: terminal-jump
const path = require('node:path');
const os = require('node:os');
const MAX = 65536;
const ALLOWED = new Set(['hello', 'byTty', 'reveal']);
const socketPath = (development = false) => path.join(os.tmpdir(), `pf-terminal-${development ? 'dev' : 'signed'}-${process.getuid()}`, 'k1-b2.sock');

function connect({ native, socket, timeoutMs = 5000, development = false, team = '', minimum = 2, makeSocket = fd => new net.Socket({ fd, readable: true, writable: true }) } = {}) {
  socket ??= socketPath(development);
  const addon = native || require(process.resourcesPath ? path.join(process.resourcesPath, 'native', 'keeper-socket.node') : path.resolve(__dirname, '../../native/keeper-focus-build/keeper-socket.node'));
  const fd = addon.connectVerified(socket, development, team, minimum);
  const wire = makeSocket(fd), pending = new Map();
  let data = Buffer.alloc(0), id = 0, closed = false;
  function close() {
    if (closed) return;
    closed = true; wire.destroy();
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('Session Keeper disconnected.')); }
    pending.clear();
  }
  wire.on('error', close); wire.on('close', close);
  wire.on('data', chunk => {
    data = Buffer.concat([data, chunk]);
    while (data.length >= 4) {
      const size = data.readUInt32BE();
      if (size < 1 || size > MAX) return close();
      if (data.length < size + 4) return;
      if (data[4] !== 1) return close();
      let message;
      try { message = JSON.parse(data.subarray(5, size + 4)); } catch { return close(); }
      data = data.subarray(size + 4);
      if (message.v !== 1) return close();
      const p = pending.get(message.re);
      if (!p) continue;
      pending.delete(message.re); clearTimeout(p.timer);
      if (message.ok === true) p.resolve(message);
      else p.reject(Object.assign(new Error('Keeper could not show that terminal.'), { code: message.code }));
    }
  });
  function call(op, fields = {}) {
    if (!ALLOWED.has(op) || closed) return Promise.reject(new Error('Unsupported focus request.'));
    const request = ++id;
    return new Promise((resolve, reject) => {
      const wait = typeof timeoutMs === 'function' ? timeoutMs() : timeoutMs;
      if (!Number.isFinite(wait) || wait <= 0) { reject(Object.assign(new Error('Terminal focus deadline passed.'), { code: 'TERMINAL_DIDNT_START' })); close(); return; }
      const timer = setTimeout(() => { pending.delete(request); reject(Object.assign(new Error('Terminal did not confirm the selected tab.'), { code: 'TERMINAL_DIDNT_START' })); close(); }, Math.max(1, Math.min(5000, wait)));
      pending.set(request, { resolve, reject, timer });
      const payload = Buffer.from(JSON.stringify({ ...fields, v: 1, id: request, op }));
      const header = Buffer.alloc(5); header.writeUInt32BE(payload.length + 1); header[4] = 1;
      try { wire.write(Buffer.concat([header, payload])); } catch (error) { pending.delete(request); clearTimeout(timer); reject(error); close(); }
    });
  }
  return { call, close };
}

module.exports = { connect, socketPath };
