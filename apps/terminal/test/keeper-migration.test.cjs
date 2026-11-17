'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), { EventEmitter } = require('node:events');
test('versioned keepers retain their own sessions and overlapping channel numbers cannot cross-route output or input', async t => {
  const calls = [], sent = [], handlers = new Map(), clients = new Map(), dialogs = [];
  let focused = true, confirm = async () => ({ response: 1 });
  const main = path.resolve(__dirname, '../main.js'), html = require('node:url').pathToFileURL(path.resolve(__dirname, '../renderer/index.html')).href;
  class Client extends EventEmitter {
    constructor(build) { super(); this.build = build; this.socket = { destroyed: false }; this.session = { sessionId: `saved-${build}`, pid: 100 + build, tty: `/dev/ttys${build}`, cwd: '/private/tmp/fixture', state: 'running', kind: 'shell', startedAt: '2026-11-17T10:00:00Z' }; }
    async call(op, fields = {}) { calls.push({ build: this.build, op, fields }); const result = op === 'list' ? { sessions: [this.session] } : op === 'attach' ? { channel: 1 } : { ok: true }; this.emit('reply', { op, fields, result }); return result; }
    write(channel, data) { calls.push({ build: this.build, op: 'write', channel, data }); return true; }
    close() { this.socket.destroyed = true; this.emit('closed'); }
    static async connect(opts) { const build = opts.minimum; const c = new Client(build); clients.set(build, c); return c; }
  }
  const app = new EventEmitter(); Object.assign(app, { commandLine: { hasSwitch: () => false }, setName() {}, requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(), getPath: () => '/private/tmp/fake-terminal-userdata', dock: { setBadge() {} } });
  let window;
  class Window extends EventEmitter {
    constructor() { super(); window = this; this.webContents = new EventEmitter(); Object.assign(this.webContents, { mainFrame: { url: html }, send: (event, value) => sent.push({ event, value }), setWindowOpenHandler() {}, session: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, webRequest: { onBeforeRequest() {} } } }); }
    async loadFile() {} show() {} focus() {} isFocused() { return focused; } isVisible() { return true; } isDestroyed() { return false; }
  }
  const fileSystem = { mkdirSync() {}, lstatSync: () => ({ isDirectory: () => true, isSymbolicLink: () => false, uid: process.getuid(), mode: 0o40700 }), existsSync: file => file.endsWith('k1-b1.sock'), watch() { throw Error('not watched in fixture'); } };
  const meta = { readMetadata: () => [], readSpend: () => ({ usd: null, byCwd: new Map() }), readCi: () => new Map(), ciForRepository: () => null, readRoster: () => ({ bus: null, peers: [], self: new Map() }), readCards: () => new Map(), readBus: () => ({ handoffs: [], notes: [] }), gitInfo: async () => null, trackTimeline() {}, trackAgents() {} };
  const electron = { app, BrowserWindow: Window, ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, dialog: { showMessageBox: async (...args) => { dialogs.push(args); return confirm(); } }, nativeTheme: { shouldUseDarkColors: true }, Menu: { setApplicationMenu() {}, buildFromTemplate: () => [] } };
  const requireFixture = name => name === 'electron' ? electron : name === 'node:fs' ? fileSystem : name === './project' ? { createProjectReader: () => ({ snapshot: async () => ({ token: 'project-fixture', files: [] }), read: async () => ({ content: 'fixture' }) }) } : name === './tab-association' ? { associateTabs: async () => new Map() } : name === './input' ? require('../input') : name === './keeper-client' ? { KeeperClient: Client } : name === './metadata' ? meta : name === './manifest.json' ? { development: true, team: '', keeperBuild: 2 } : name === './takeover' ? {} : name.endsWith('keeper-socket.node') ? {} : require(name);
  const timers = new Set(); const interval = (...args) => { const id = setInterval(...args); timers.add(id); return id; };
  t.after(() => { app.emit('before-quit'); for (const id of timers) clearInterval(id); });
  vm.runInNewContext(fs.readFileSync(main, 'utf8'), { require: requireFixture, __dirname: path.dirname(main), process: { ...process, argv: [], resourcesPath: '/fixture/resources' }, Buffer, console, setTimeout, clearTimeout, setInterval: interval, clearInterval });
  await new Promise(resolve => setTimeout(resolve, 20));
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const invoke = (name, value) => handlers.get('terminal:' + name)(event, value);
  const ready = await invoke('ready'); assert.equal(ready.sessions.length, 2); assert.deepEqual([...clients.keys()].sort(), [1, 2]);
  assert.equal(ready.sessions.find(s => s.sessionId === 'saved-1').pid, 101);
  await invoke('select', 'saved-1'); await invoke('write', { sessionId: 'saved-1', data: 'a' });
  assert.equal(calls.filter(c => c.op === 'write').at(-1).build, 1);
  await invoke('select', 'saved-2'); await invoke('write', { sessionId: 'saved-2', data: 'b' });
  assert((await invoke('project', { sessionId: 'saved-1', action: 'snapshot' })).error, 'a renderer cannot browse another terminal session');
  assert((await invoke('project', { sessionId: 'saved-2', action: 'file', token: 'invented', fileId: 'x' })).error, 'file reads need the selected session’s issued project grant');
  const project = await invoke('project', { sessionId: 'saved-2', action: 'snapshot' }); assert.equal(project.project.token, 'project-fixture');
  const file = await invoke('project', { sessionId: 'saved-2', action: 'file', token: 'project-fixture', fileId: 'x' }); assert.equal(file.file.content, 'fixture');
  assert.equal(calls.filter(c => c.op === 'write').at(-1).build, 2);
  assert(calls.some(c => c.build === 1 && c.op === 'detach'), 'switching keeper detaches only the previous screen channel');
  sent.length = 0; clients.get(1).emit('data', { channel: 1, data: Buffer.from('old') }); clients.get(2).emit('data', { channel: 1, data: Buffer.from('current') });
  const data = sent.filter(s => s.event === 'terminal:data'); assert.equal(data.length, 1); assert.equal(data[0].value.sessionId, 'saved-2'); assert.equal(Buffer.from(data[0].value.data, 'base64').toString(), 'current');
  const noRequest = await invoke('focus-shown', { sessionId: 'saved-2', token: 'invented' }); assert(noRequest.error); assert(!calls.some(c => c.op === 'shown'));
  assert(!calls.some(c => c.op === 'spawn' || c.op === 'signal' || c.op === 'shutdown'), 'discovery and switching never restart or stop existing sessions');
  const wrapped = '\x1b[200~plain single line\x1b[201~';
  const plain = await invoke('write', { sessionId: 'saved-2', data: wrapped });
  assert.equal(plain.ok, true); assert.equal(dialogs.length, 0); assert.equal(calls.filter(c => c.op === 'write').at(-1).data, wrapped, 'bracketed paste framing reaches the program unchanged');
  confirm = async () => { focused = false; setTimeout(() => { focused = true; }, 25); return { response: 1 }; };
  const risky = '\x1b[200~first\nsecond\x1b[201~', beforePaste = calls.filter(c => c.op === 'write').length;
  const restored = await invoke('write', { sessionId: 'saved-2', data: risky });
  assert.equal(restored.ok, true); assert.equal(dialogs.length, 1); assert.equal(calls.filter(c => c.op === 'write').length, beforePaste + 1, 'reviewed paste is delivered exactly once after natural focus returns');
  confirm = async () => { await invoke('select', 'saved-1'); return { response: 1 }; };
  const beforeStale = calls.filter(c => c.op === 'write').length;
  const stale = await invoke('write', { sessionId: 'saved-2', data: risky });
  assert.match(stale.error, /cancelled/); assert.equal(calls.filter(c => c.op === 'write').length, beforeStale, 'changed selection receives no paste');
  await invoke('select', 'saved-2');
  confirm = async () => { clients.get(2).socket.destroyed = true; return { response: 1 }; };
  const closed = await invoke('write', { sessionId: 'saved-2', data: risky });
  assert.match(closed.error, /cancelled/); assert.equal(calls.filter(c => c.op === 'write').length, beforeStale, 'closed connection receives no paste'); clients.get(2).socket.destroyed = false;
  confirm = async () => { window.webContents.mainFrame.url = 'file:///changed-document'; return { response: 1 }; };
  const documentChanged = await invoke('write', { sessionId: 'saved-2', data: risky });
  assert.match(documentChanged.error, /cancelled/); assert.equal(calls.filter(c => c.op === 'write').length, beforeStale, 'changed document receives no paste'); window.webContents.mainFrame.url = html;
  confirm = async () => { focused = false; return { response: 1 }; };
  const background = await invoke('write', { sessionId: 'saved-2', data: risky });
  assert.match(background.error, /cancelled/); assert.equal(calls.filter(c => c.op === 'write').length, beforeStale, 'focus timeout cancels instead of stealing focus or replaying later'); focused = true;
  confirm = async () => ({ response: 0 });
  const cancelled = await invoke('write', { sessionId: 'saved-2', data: risky });
  assert.equal(cancelled.cancelled, true); assert.equal(calls.filter(c => c.op === 'write').length, beforeStale);
  const beforeMouse = dialogs.length;
  const mouse = await invoke('write', { sessionId: 'saved-2', data: '\x1b[<32;12;5M', inputType: 'terminal' });
  assert.equal(mouse.ok, true); assert.equal(dialogs.length, beforeMouse);
  const clipboardMouse = await invoke('write', { sessionId: 'saved-2', data: '\x1b[<32;12;5M', inputType: 'paste', pasteText: '\x1b[<32;12;5M' });
  assert.equal(clipboardMouse.cancelled, true); assert.equal(dialogs.length, beforeMouse + 1);
  let releaseReview;
  confirm = () => new Promise(resolve => { releaseReview = resolve; });
  const pending = invoke('write', { sessionId: 'saved-2', data: 'first\rsecond', inputType: 'paste', pasteText: 'first\nsecond' });
  await new Promise(resolve => setTimeout(resolve, 0));
  const opened = dialogs.length, writesBeforeBurst = calls.filter(c => c.op === 'write').length;
  assert.equal((await invoke('write', { sessionId: 'saved-2', data: '\x1b[<32;4;5M', inputType: 'terminal' })).cancelled, true);
  assert.equal((await invoke('write', { sessionId: 'saved-2', data: risky })).cancelled, true);
  assert.equal(dialogs.length, opened, 'a burst cannot enqueue native paste sheets');
  assert.equal(calls.filter(c => c.op === 'write').length, writesBeforeBurst, 'no input crosses an active review');
  releaseReview({ response: 0 }); assert.equal((await pending).cancelled, true);
  assert.equal((await invoke('write', { sessionId: 'saved-2', data: '\x1b[<32;4;5M', inputType: 'terminal' })).ok, true, 'normal protocol resumes after cancel without a queued sheet');


});
