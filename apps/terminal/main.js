'use strict';
// Refuse debugging before loading any app code or connecting to the keeper.
const { app, BrowserWindow, ipcMain, dialog, nativeTheme, Menu } = require('electron');
const blocked = ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address', 'remote-allow-origins', 'js-flags', 'inspect', 'inspect-brk', 'inspect-port', 'debug'];
if (blocked.some((x) => app.commandLine.hasSwitch(x)) || process.argv.some((x) => /^--(?:inspect|remote-debugging|debug)/.test(x))) { app.exit(1); } else {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const { execFile } = require('node:child_process');
  const manifest = require('./manifest.json');
  const { KeeperClient } = require('./keeper-client');
  const { inputNeedsReview, waitForPasteFocus } = require('./input');
  const { associateTabs } = require('./tab-association');
  const { readMetadata, readSpend, readCi, ciForRepository, readRoster, readBus, readCards, gitInfo, trackTimeline, trackAgents } = require('./metadata');
  const takeover = require('./takeover');
  const projectReader = require('./project').createProjectReader();
  const native = require('./native/keeper-socket/keeper-socket.node');
  let window, client, sessions = [], rows = [], active = null, channel = null, selectedEpoch = 0, attaching = null;
  let polling = null, refreshQueued = false, quitting = false, finishStartup;
  let ignoreInputUntil = 0, pasteReviewActive = false;
  const focusRequests = new Map(), legacyClients = new Map(), sessionClients = new Map();
  let attachedClient = null;
  let observed = [], totals = { spendToday: null, unpricedTurns: 0, day: null }, bus = null, handoffs = [], notes = [], lastSent = '';
  const history = new Map(), gitCache = new Map(), agentStarts = new Map();
  let tabAssociations = new Map();
  const startup = new Promise(resolve => { finishStartup = resolve; });
  app.setName(manifest.development ? 'Plexiform Terminal Development Preview' : 'Plexiform Terminal');
  const labArg = process.argv.find((x) => x.startsWith('--lab-state-root='));
  if (manifest.development && labArg) {
    const dir = labArg.slice('--lab-state-root='.length);
    if (!path.isAbsolute(dir) || path.resolve(dir) !== dir || !dir.startsWith('/private/tmp/pf-terminal-lab-')) throw Error('Lab state must be in the temporary folder.');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); app.setPath('userData', dir);
  }
  const keepSpellcheckOffline = ses => { if (process.platform === 'darwin') return; ses.setSpellCheckerEnabled(false); ses.setSpellCheckerDictionaryDownloadURL('http://127.0.0.1:9/'); }; // privacy-flow: spellcheck-off
  app.on('session-created', keepSpellcheckOffline);
  // Files can arrive before the window or keeper exist; they wait in order.
  const pendingFiles = []; let drainFiles = null;
  app.on('open-file', (event, file) => { event.preventDefault(); pendingFiles.push(file); drainFiles?.(); });
  if (!app.requestSingleInstanceLock()) app.quit();
  else {
    const html = path.join(__dirname, 'renderer/index.html');
    const snapshot = () => ({ sessions, rows, totals, bus, handoffs, notes, development: manifest.development, connected: Boolean((client && !client.socket.destroyed) || [...legacyClients.values()].some(c => !c.socket.destroyed)) });
    const dataDir = () => labArg ? path.join(app.getPath('userData'), 'fixture-data') : path.join(os.homedir(), '.claude-traffic-light');
    const metadataDir = () => labArg ? path.join(app.getPath('userData'), 'fixture-metadata') : path.join(os.homedir(), '.claude-traffic-light/sessions');
    // Plexiform's own app data (card records, the Tasks helper's trace copy).
    const plexiformDir = () => labArg ? dataDir() : path.join(os.homedir(), 'Library/Application Support/Plexiform');
    const projectFolders = new Map(), projectTokens = new Map(), editSessions = new Map(), chosenProjects = new Set();
    let dirtyDocuments = 0;
    let projectRequest = 0;
    // Folder git status is cached and refreshed in the background so a slow
    // repository never delays the session list.
    function git(cwd) {
      if (!cwd) return null;
      const entry = gitCache.get(cwd), now = Date.now();
      if (!entry || (!entry.pending && now - entry.at > 15000)) {
        if (gitCache.size > 64 && !entry) gitCache.delete(gitCache.keys().next().value);
        const next = { at: now, info: entry?.info ?? null, pending: true }; gitCache.set(cwd, next);
        void gitInfo(cwd).then((info) => { next.info = info; next.at = Date.now(); next.pending = false; publish(); });
      }
      return entry?.info ?? null;
    }
    function publish() {
      const spend = readSpend(dataDir()), ci = readCi(dataDir()), roster = readRoster(dataDir()), cards = readCards(path.join(plexiformDir(), 'work-capture.json'));
      totals = { spendToday: spend.usd, unpricedTurns: spend.unpricedTurns, day: spend.day };
      bus = roster.bus ? { ...roster.bus, peers: roster.peers } : null;
      // The Tasks helper writes its own copy when it runs without the shared path;
      // each rotates to .1 at 5 MB, and the recent hand-offs may sit in either.
      const traces = labArg ? [path.join(dataDir(), 'bus-trace.jsonl')] : [path.join(dataDir(), 'bus-trace.jsonl'), path.join(plexiformDir(), 'tasks/bus-trace.jsonl')];
      ({ handoffs, notes } = readBus(traces.flatMap((file) => [`${file}.1`, file])));
      for (const row of observed) {
        const info = row.remote ? null : git(row.cwd);
        row.projectScope = info?.projectScope ?? null;
        row.tabId = tabAssociations.get(row.id) ?? null;
        row.branch = info?.branch ?? null; row.changes = info ? { count: info.changed, files: info.files } : null;
        row.ci = ciForRepository(ci, info);
        const usd = row.cwd ? spend.byCwd.get(row.cwd) : undefined;
        row.cost = Number.isFinite(usd) ? { usd: Math.round(usd * 100) / 100, scope: 'folder-today' } : null;
        const me = row.key ? roster.self.get(row.key) : null;
        // The roster is current only while Plexiform runs; the card records say where this session's cards went before.
        row.handle = me?.handle ?? null; row.board = me?.board ?? (row.key ? cards.get(row.key) : null) ?? null; row.notesWaiting = me?.notesWaiting ?? null;
        row.communication = { observed: true, notes: me?.notesAvailable === true, rosterCurrent: Boolean(me), waiting: me?.notesWaiting ?? null };
        if (row.tabId && row.cwd && !chosenProjects.has(row.tabId)) projectFolders.set(row.tabId, row.cwd);
      }
      rows = observed.map((row) => ({ ...row }));
      sessions = sessions.map((s) => { const info = git(s.cwd), projectInfo = git(projectFolders.get(s.sessionId) || s.cwd); return { ...s, projectScope: projectInfo?.projectScope ?? null, branch: info?.branch ?? null, changes: info ? { count: info.changed, files: info.files } : null }; });
      // A tick that changed nothing is not sent: the window re-renders on its own clock.
      const next = snapshot(), json = JSON.stringify(next);
      if (json === lastSent) return;
      lastSent = json; send('state', next);
    }
    const send = (event, data) => { if (window && !window.isDestroyed()) window.webContents.send(`terminal:${event}`, data); };
    const notice = (s) => send('notice', String(s).slice(0, 400));
    const assertDocument = (event, focused = false) => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== require('node:url').pathToFileURL(html).href) throw Error('Terminal document is not current.');
      if (focused && (!window.isFocused() || !window.isVisible())) throw Error('Focus the terminal window first.');
    };
    const handle = (name, focused, fn, { inlineErrors = false } = {}) => ipcMain.handle(`terminal:${name}`, async (event, value) => { assertDocument(event, focused); try { return await fn(value, event); } catch (e) { if (!inlineErrors) notice(e.message); return { error: e.message }; } });
    handle('project', true, async (value, event) => {
      const id = value?.sessionId, session = sessions.find(s => s.sessionId === id);
      if (!session || active !== id) throw Error('Select this terminal session before opening its project.');
      if (!['snapshot', 'open', 'file', 'save', 'release'].includes(value?.action)) throw Error('Choose a supported project action.');
      const epoch = selectedEpoch, request = ++projectRequest;
      const current = () => { assertDocument(event, true); if (epoch !== selectedEpoch || active !== id || request !== projectRequest) throw Error('Session selection changed. Open the project again.'); };
      if (value.action === 'release') {
        const owners = editSessions.get(value.editToken);
        if (owners?.has(id)) {
          if (owners.size === 1 && !projectReader.release(value.editToken)) return { ok: false };
          owners.delete(id); if (!owners.size) editSessions.delete(value.editToken);
        }
        return { ok: true };
      }
      if (value.action === 'save') {
        if (!editSessions.get(value.editToken)?.has(id)) throw Error('Reopen this file in the selected session before saving.');
        return { saved: await projectReader.save(value.editToken, value.revision, value.content, { keep: () => { current(); return true; } }) };
      }
      if (value.action === 'file') {
        if (projectTokens.get(id) !== value.token) throw Error('Refresh the selected project before opening a file.');
        const file = await projectReader.read(value.token, value.fileId); current();
        if (file.editToken) { const owners = editSessions.get(file.editToken) || new Set(); owners.add(id); editSessions.set(file.editToken, owners); }
        return { file };
      }
      let cwd = projectFolders.get(id) || session.cwd;
      if (value.action === 'open') {
        const choice = await dialog.showOpenDialog(window, { title: 'Open a project for this session', properties: ['openDirectory'] });
        current(); if (choice.canceled || choice.filePaths?.length !== 1) return { cancelled: true };
        cwd = choice.filePaths[0];
      }
      const project = await projectReader.snapshot(cwd, { query: value.query ?? '' }); current();
      projectFolders.set(id, cwd); projectTokens.set(id, project.token);
      if (value.action === 'open') chosenProjects.add(id);
      return { project };
    }, { inlineErrors: true });
    handle('drafts', false, value => { if (Number.isSafeInteger(value?.count) && value.count >= 0 && value.count <= 64) dirtyDocuments = value.count; return { ok: true }; });
    function refresh() {
      if (polling) { refreshQueued = true; return polling; }
      polling = (async () => {
        do {
          refreshQueued = false;
          try {
            // Observed agents stay visible even when the keeper is unavailable.
            const next = [], owners = new Map(), collisions = new Set();
            for (const [build, owner] of [[manifest.keeperBuild, client], ...legacyClients]) {
              let listed;
              if (owner && !owner.socket.destroyed) { try { listed = (await owner.call('list')).sessions || []; } catch (e) { notice(e.message); } }
              listed ??= sessions.filter(s => s.keeperBuild === build).map(s => ({ ...s, state: s.state === 'running' ? 'unknown' : s.state }));
              for (const session of listed) {
                if (owners.has(session.sessionId)) { collisions.add(session.sessionId); continue; }
                next.push({ ...session, keeperBuild: build }); owners.set(session.sessionId, owner);
              }
            }
            sessionClients.clear(); for (const [id, owner] of owners) if (!collisions.has(id)) sessionClients.set(id, owner);
            sessions = next.filter(s => !collisions.has(s.sessionId));
            const nextObserved = readMetadata(metadataDir());
            const nextAssociations = await associateTabs(nextObserved, sessions);
            observed = nextObserved; tabAssociations = nextAssociations;
            trackTimeline(history, observed); trackAgents(agentStarts, observed); publish();
            const needs = rows.filter((r) => r.bucket === 'needs').length;
            app.dock?.setBadge(needs ? String(needs) : '');
          } catch (e) { notice(e.message); }
        } while (refreshQueued);
      })().finally(() => { polling = null; });
      return polling;
    }
    async function select(id) {
      if (typeof id !== 'string' || !sessions.some((s) => s.sessionId === id)) throw Error('That terminal is no longer available.');
      const owner = sessionClients.get(id);
      if (!owner || owner.socket.destroyed) throw Error('The keeper for that terminal is unavailable; its session was left untouched.');
      const previous = attachedClient, previousChannel = channel;
      const epoch = ++selectedEpoch; active = id; channel = null; attachedClient = owner;
      if (previous && previous !== owner && previousChannel && !previous.socket.destroyed) await previous.call('detach', { channel: previousChannel });
      const result = await owner.call('attach', { sessionId: id, cols: 100, rows: 30 });
      if (epoch !== selectedEpoch) { await owner.call('detach', { channel: result.channel }); return { error: 'Selection changed.' }; }
      channel = result.channel; return { ok: true };
    }
    function executable(kind) {
      if (kind === 'shell') return '/bin/zsh';
      if (!['claude', 'codex'].includes(kind)) throw Error('Choose a shell, Claude or Codex tab.');
      if (kind === 'codex') {
        const bundled = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
        try { fs.accessSync(bundled, fs.constants.X_OK); return fs.realpathSync(bundled); } catch { /* continue to installed CLI */ }
      }
      for (const folder of [path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.npm-global/bin')]) {
        try { const file = fs.realpathSync(path.join(folder, kind)); fs.accessSync(file, fs.constants.X_OK); return file; } catch { /* next fixed location */ }
      }
      throw Error(`${kind === 'claude' ? 'Claude Code' : 'Codex CLI'} is not installed in a supported location. Install and sign in to it first.`);
    }
    let reconnecting = null;
    handle('reconnect', true, async () => {
      if (client && !client.socket.destroyed) return { ok: true };
      reconnecting ??= (async () => { client = null; active = null; channel = null; ++selectedEpoch; await connect(); })().finally(() => { reconnecting = null; });
      await reconnecting; void startDrain(); return { ok: true };
    });
    handle('ready', false, async () => { await startup; await refresh(); return snapshot(); });
    const home = () => labArg ? app.getPath('userData') : os.homedir();
    const isDir = (dir) => { try { return typeof dir === 'string' && path.isAbsolute(dir) && fs.statSync(dir).isDirectory(); } catch { return false; } };
    // New tabs start where the selected tab is (keeper tab or observed agent),
    // otherwise in the home folder. Paths never come from the renderer.
    function folderFor(from) {
      const dir = typeof from === 'string' ? (projectFolders.get(from) ?? sessions.find((s) => s.sessionId === from)?.cwd ?? observed.find((r) => r.id === from)?.cwd) : null;
      return isDir(dir) ? dir : home();
    }
    async function start(kind, cwd) {
      if (!client || client.socket.destroyed) throw Error('Session Keeper is offline. Choose Reconnect first.');
      const exe = executable(kind);
      const result = await client.call('spawn', { kind, argv: kind === 'shell' ? [exe, '-l'] : [exe], cwd, env: {}, origin: { by: 'terminal', taskId: null }, cols: 100, rows: 30, reveal: true });
      await refresh(); return sessions.find((s) => s.sessionId === result.sessionId);
    }
    handle('spawn', true, async (value) => ({ session: await start(value?.kind, folderFor(value?.from)) }));
    // Take-over: open-file for a .command. The script runs in a new tab of our
    // own (never an existing or external session) once the window attaches it.
    async function openCommand(file) {
      const problem = takeover.commandFileProblem(file);
      if (problem) throw Error(problem);
      if (await takeover.quarantined(file)) throw Error('That .command file was downloaded and is quarantined; it was not run.');
      window.show(); window.focus();
      const tmp = [os.tmpdir(), fs.realpathSync(os.tmpdir())].map((d) => d.replace(/\/+$/, ''));
      if (!takeover.isPlexiformHandoff(file, tmp)) {
        const r = await dialog.showMessageBox(window, { type: 'question', buttons: ['Cancel', 'Run in new tab'], defaultId: 0, cancelId: 0, message: `Run “${path.basename(file)}” in a new terminal tab?`, detail: `${file}\n\nThis script can run any command as you.` });
        if (r.response !== 1) return;
      }
      const session = await start('shell', path.dirname(file));
      if (!session) throw Error('The new tab did not start.');
      send('open', { sessionId: session.sessionId });
      for (let i = 0; i < 40 && (active !== session.sessionId || !channel); i++) await new Promise((r) => setTimeout(r, 100));
      if (active !== session.sessionId || !channel) await select(session.sessionId);
      if (!attachedClient?.write(channel, takeover.runLine(file))) throw Error('The script could not be started in its tab.');
    }
    function startDrain() {
      let running = false;
      drainFiles = async () => {
        if (running) return; running = true;
        try { while (pendingFiles.length) { const file = pendingFiles.shift(); try { await openCommand(file); } catch (e) { notice(e.message); } } } finally { running = false; }
      };
      return drainFiles();
    }
    handle('select', false, async (id) => {
      // Serialize attaches; the keeper has exactly one data owner per tab.
      if (attaching) await attaching.catch(() => {});
      const work = select(id); attaching = work; try { return await work; } finally { if (attaching === work) attaching = null; }
    });
    handle('focus-shown', true, async (value) => {
      const pending = focusRequests.get(value?.token);
      if (!pending || pending.sessionId !== value?.sessionId || active !== pending.sessionId || !channel || client?.socket.destroyed) throw Error('The requested terminal is no longer selected.');
      focusRequests.delete(value.token);
      return client.call('shown', { sessionId: pending.sessionId, token: value.token });
    });
    handle('write', true, async (value, event) => {
      if (Date.now() < ignoreInputUntil) return { error: 'Terminal just switched focus; input is held briefly.' };
      if (value?.sessionId !== active || !channel || typeof value.data !== 'string' || Buffer.byteLength(value.data) > 60000) throw Error('Only the focused terminal can receive input.');
      const id = active, ch = channel, epoch = selectedEpoch, owner = attachedClient;
      const current = () => {
        if (id !== active || ch !== channel || epoch !== selectedEpoch || owner !== attachedClient || !owner || owner.socket.destroyed || Date.now() < ignoreInputUntil || !window || window.isDestroyed() || !window.isVisible() || !sessions.some(s => s.sessionId === id && s.state === 'running')) return false;
        try { assertDocument(event); return true; } catch { return false; }
      };
      const review = inputNeedsReview(value);
      // A clipboard review owns this input boundary until it finishes. Events
      // already queued before the native sheet cannot enqueue more sheets.
      if (pasteReviewActive) return { cancelled: true };
      if (review) pasteReviewActive = true;
      try {
        if (review) {
          const r = await dialog.showMessageBox(window, { type: 'question', buttons: ['Cancel', 'Paste into this terminal'], defaultId: 0, cancelId: 0, message: 'Paste this into the selected terminal?', detail: 'It contains multiple lines or control characters and could run commands. Review the clipboard before continuing.' });
          if (r.response !== 1) return { cancelled: true };
          if (!await waitForPasteFocus({ isCurrent: current, isFocused: () => window.isFocused() })) throw Error('Terminal selection or focus changed; paste was cancelled.');
        }
        if (!current() || !window.isFocused()) throw Error('Terminal selection or focus changed; paste was cancelled.');
        return { ok: owner.write(ch, value.data) === true };
      } finally { if (review) pasteReviewActive = false; }
    });
    handle('resize', false, async (v) => {
      if (v?.sessionId !== active || !channel || !Number.isInteger(v.cols) || !Number.isInteger(v.rows) || v.cols < 1 || v.cols > 400 || v.rows < 1 || v.rows > 200) return { error: 'Invalid terminal size.' };
      return attachedClient.call('resize', { channel, cols: v.cols, rows: v.rows });
    });
    handle('detach', false, async (v) => { if (v?.sessionId === active && channel) { await attachedClient.call('detach', { channel }); channel = null; active = null; attachedClient = null; ++selectedEpoch; } return { ok: true }; });
    handle('stop', true, async (v) => {
      if (v?.sessionId !== active || !sessions.some((s) => s.sessionId === v.sessionId)) throw Error('Select the terminal you want to end.');
      const target = sessions.find(s => s.sessionId === v.sessionId), epoch = selectedEpoch;
      const r = await dialog.showMessageBox(window, { type: 'warning', buttons: ['Keep running', 'End this terminal'], defaultId: 0, cancelId: 0, message: 'End this terminal session?', detail: `${target.kind} in ${target.cwd} will receive a hang-up signal. Closing the window normally keeps terminals running.` });
      if (r.response !== 1 || !window.isFocused() || active !== target.sessionId || selectedEpoch !== epoch) return { cancelled: true };
      await sessionClients.get(v.sessionId).call('signal', { sessionId: v.sessionId, signal: 'HUP' }); await refresh(); return { ok: true };
    });
    // Hook files, the roster, the trace and the card records change on disk; a
    // watcher on each folder refreshes within WATCH_DEBOUNCE_MS of a burst (and at
    // most every WATCH_MAX_MS while writes keep coming). fs.watch can miss events
    // or fail on a folder that appears later, so a slow poll stays as the fallback
    // and re-attaches watchers that are missing.
    const WATCH_DEBOUNCE_MS = 120, WATCH_MAX_MS = 600, POLL_MS = 10000;
    const watchers = new Map();
    let debounce = null, burstAt = 0;
    function changed() {
      const now = Date.now(); if (!debounce) burstAt = now;
      clearTimeout(debounce);
      debounce = setTimeout(() => { debounce = null; void refresh(); }, now - burstAt >= WATCH_MAX_MS ? 0 : WATCH_DEBOUNCE_MS);
    }
    function watchData() {
      // Only the files the window shows: Plexiform's folders hold much else that changes.
      const trace = (f) => /^bus-trace\.jsonl(?:\.1)?$/.test(f);
      const dirs = [[metadataDir(), (f) => /\.json$/.test(f)], [dataDir(), (f) => trace(f) || f === 'git-signals.json' || f === 'port' || f === 'usage'],
        [path.join(dataDir(), 'awareness'), (f) => f === 'roster.json'], [path.join(dataDir(), 'usage/daily'), () => true],
        [plexiformDir(), (f) => f === 'work-capture.json' || trace(f)], [path.join(plexiformDir(), 'tasks'), trace]];
      const byDir = new Map();
      for (const [dir, test] of dirs) byDir.set(dir, [...(byDir.get(dir) || []), test]);
      for (const [dir, tests] of byDir) {
        const wanted = (f) => tests.some((t) => t(f));
        if (watchers.has(dir)) continue;
        try {
          // A null filename (some platforms) counts as a change.
          const w = fs.watch(dir, { persistent: false }, (_event, file) => { if (!file || wanted(String(file))) changed(); });
          w.on('error', () => { w.close(); watchers.delete(dir); });
          watchers.set(dir, w);
        } catch { /* missing folder: the poll retries */ }
      }
    }
    const poll = setInterval(() => { watchData(); void refresh(); }, POLL_MS); poll.unref();
    app.on('before-quit', () => { clearInterval(poll); clearTimeout(debounce); for (const w of watchers.values()) w.close(); watchers.clear(); });
    async function connect() {
      const socketDir = path.join(os.tmpdir(), `pf-terminal-${manifest.development ? 'dev' : 'signed'}-${process.getuid()}`);
      fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
      const st = fs.lstatSync(socketDir); if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o077)) throw Error('Keeper socket folder is not private.');
      // Lab tests get a dedicated socket and never see user terminals.
      const socketPath = path.join(socketDir, labArg ? `lab-${require('node:crypto').createHash('sha256').update(app.getPath('userData')).digest('hex').slice(0, 10)}.sock` : `k1-b${manifest.keeperBuild}.sock`);
      const connect = () => KeeperClient.connect({ socketPath, native, development: manifest.development, team: manifest.team, minimum: manifest.keeperBuild });
      try { client = await connect(); } catch (e) {
        if (e.code !== 'KEEPER_DOWN') throw e;
        const embedded = path.join(process.resourcesPath, 'keeper/Plexiform Session Keeper.app');
        const target = path.join(app.getPath('userData'), `Keeper/${manifest.keeperBuild}/Plexiform Session Keeper.app`);
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        if (!fs.existsSync(target)) fs.cpSync(embedded, target, { recursive: true, errorOnExist: true, force: false });
        // Signature is checked by the audit-token addon before any data/control
        // is sent. No remote command or environment enters this launch.
        await new Promise((resolve, reject) => execFile('/usr/bin/open', ['-n', '-g', '-j', target, '--args', '--socket', socketPath, ...(labArg ? ['--test-home', app.getPath('userData')] : [])], { timeout: 10000 }, (e) => e ? reject(e) : resolve())); // privacy-flow: terminal-keeper-local
        for (let tries = 0; tries < 30; tries++) {
          await new Promise((r) => setTimeout(r, 100));
          try { client = await connect(); break; } catch (err) { if (err.code !== 'KEEPER_DOWN') throw err; }
        }
        if (!client) throw Error('Session Keeper did not start. Existing sessions were left alone.');
      }
      wireClient(client);
      // Existing older keepers are connected in place, never replaced/restarted.
      // Their PTYs retain their original owner and input/data route.
      if (!labArg && manifest.keeperBuild > 1 && !legacyClients.has(1)) {
        const older = path.join(socketDir, 'k1-b1.sock');
        if (fs.existsSync(older)) {
          try { const previous = await KeeperClient.connect({ socketPath: older, native, development: manifest.development, team: manifest.team, minimum: 1 }); legacyClients.set(1, previous); wireClient(previous); }
          catch { notice('A previous keeper could not be reconnected. Its sessions were left running and were not replaced.'); }
        }
      }
      await refresh();
    }
    function wireClient(target) {
      target.on('reply', (e) => { if (target === attachedClient && e.op === 'attach' && e.fields.sessionId === active) channel = e.result.channel; });
      target.on('data', (e) => {
        if (target === attachedClient && e.channel === channel && active) send('data', { sessionId: active, data: e.data.toString('base64') });
      });
      target.on('event', (e) => {
        if (e.ev === 'session.added' || e.ev === 'session.exited') refresh();
        if (target === client && e.ev === 'reveal' && typeof e.sessionId === 'string' && typeof e.token === 'string') {
          void (async () => {
            await refresh();
            if (!sessions.some(s => s.sessionId === e.sessionId && s.state === 'running')) return;
            focusRequests.set(e.token, { sessionId: e.sessionId });
            setTimeout(() => focusRequests.delete(e.token), 4500).unref();
            ignoreInputUntil = Date.now() + 500;
            window.show(); window.focus(); send('open', { sessionId: e.sessionId, token: e.token });
          })().catch(error => notice(error.message));
        }
      });
      target.on('notice', notice); target.on('closed', () => { if (attachedClient === target) channel = null; lastSent = ''; send('state', snapshot()); notice('Session Keeper disconnected. Choose Reconnect in the sidebar; tabs were not retried.'); });
    }
    app.on('second-instance', () => { window?.show(); window?.focus(); });
    const keepDrafts = () => dirtyDocuments > 0 && dialog.showMessageBoxSync(window, { type: 'question', message: 'Keep editing your unsaved files?', detail: 'Closing now discards unsaved editor drafts. Your terminal processes keep running.', buttons: ['Keep editing', 'Discard drafts and close'], defaultId: 0, cancelId: 0 }) === 0;
    app.on('before-quit', event => { if (keepDrafts()) { event.preventDefault(); return; } dirtyDocuments = 0; quitting = true; client?.close(); for (const previous of legacyClients.values()) previous.close(); });
    app.on('window-all-closed', () => app.quit());
    app.whenReady().then(async () => {
      // No View menu: ⌘0–9, ⌘J, ⌘P and ⌘T belong to the window, and reload/zoom are not offered.
      Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
      window = new BrowserWindow({ width: 1360, height: 860, minWidth: 820, minHeight: 540, show: false, titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 18 }, title: manifest.development ? 'Plexiform Terminal · Development Preview' : 'Plexiform Terminal', backgroundColor: nativeTheme.shouldUseDarkColors ? '#0e0f12' : '#f7f7f8', webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, webSecurity: true, devTools: false } });
      keepSpellcheckOffline(window.webContents.session);
      window.on('close', event => { if (!quitting && keepDrafts()) event.preventDefault(); else dirtyDocuments = 0; });
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', (e) => e.preventDefault());
      window.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      window.webContents.session.setPermissionCheckHandler(() => false);
      // Requests stay inside packaged local assets; telemetry never leaves this Mac.
      window.webContents.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('file://') && !details.url.startsWith('devtools://') }));
      window.webContents.on('render-process-gone', () => { active = null; channel = null; ++selectedEpoch; client?.close(); for (const previous of legacyClients.values()) previous.close(); });
      await window.loadFile(html); window.show();
      try { await connect(); } catch (e) { finishStartup(); notice(e.message); send('state', snapshot()); await dialog.showMessageBox(window, { type: 'error', message: 'Plexiform Terminal could not connect', detail: e.message }); } finally { finishStartup(); }
      watchData();
      // Like any terminal: with no tabs and nothing handed over, open a shell at home.
      if (!labArg && client && !pendingFiles.length && !sessions.length) { try { await start('shell', home()); } catch (e) { notice(e.message); } }
      if (client) void startDrain();
      // Fixed disposable packaged acceptance. Available only in a dev artifact
      // with an isolated clean HOME/socket; no arbitrary commands or paths.
      // Fixed screenshot pass for the development preview, same isolation as the
      // smoke: one disposable shell, fixture data a driver writes into the lab
      // folder, captures of the real window, then the shell and keeper stop.
      if (manifest.development && labArg && process.argv.includes('--lab-shots')) {
        const lab = app.getPath('userData'), wait = (ms) => new Promise(r => setTimeout(r, ms));
        const run = (js) => window.webContents.executeJavaScript(js);
        // An occluded window stops painting and capturePage returns its last frame.
        const shot = async (name) => {
          window.moveTop(); await wait(700);
          const state = await run("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r({ overview: !document.getElementById('overview-view').hidden, session: !document.getElementById('session-view').hidden, current: document.querySelector('.srow[aria-current]')?.dataset.key || null }))))");
          fs.appendFileSync(path.join(lab, 'lab-shots.log'), `${name} ${JSON.stringify(state)}\n`, { mode: 0o600 });
          fs.writeFileSync(path.join(lab, `shot-${name}.png`), (await window.webContents.capturePage(undefined, { stayHidden: true })).toPNG(), { mode: 0o600 });
        };
        window.webContents.setBackgroundThrottling(false);
        let shellId;
        try {
          if (!client) throw Error('Screenshot pass has no authenticated keeper.');
          window.setSize(1440, 900); window.center();
          const shell = await start('shell', isDir(path.join(lab, 'plexiform')) ? path.join(lab, 'plexiform') : lab); shellId = shell.sessionId;
          fs.writeFileSync(path.join(lab, 'lab-shell.json'), JSON.stringify({ pid: shell.pid }), { mode: 0o600 });
          for (let i = 0; i < 40 && (active !== shellId || !channel); i++) await wait(100);
          window.focus();
          for (const ch of "clear; print -P '%F{green}❯%f npm test -- registry'; print -P '%F{green}✔%f registry resolves every adapter (4.1ms)'; print -P '%F{green}✔%f enrol keeps the bus handle stable (2.7ms)'; print -P '%F{8}ℹ tests 31 · pass 31 · fail 0%f'\r") {
            const result = await run(`window.terminal.write(${JSON.stringify({ sessionId: shellId, data: ch })})`);
            if (result?.error || !result?.ok) throw Error(result?.error || 'Lab shell input was refused.');
          }
          for (let i = 0; i < 6000 && !fs.existsSync(path.join(lab, 'lab-shots.go')); i++) await wait(100);
          await refresh();
          await run(`document.querySelector('[data-tab-id="${shellId}"]').click()`); await shot('session');
          await run("document.querySelector('#nav-overview').click(); document.querySelector('[data-range=\"15\"]').click(); document.querySelector('.earlier') && (document.querySelector('.earlier').open = true)"); await shot('overview');
          await run("document.querySelector('.group-needs .srow')?.click()"); await shot('readonly');
          nativeTheme.themeSource = 'light'; await wait(300);
          await run("document.querySelector('#nav-overview').click()"); await shot('overview-light');
          await run(`document.querySelector('[data-tab-id="${shellId}"]').click()`); await shot('session-light');
        } catch (e) {
          fs.writeFileSync(path.join(lab, 'lab-shots-error.txt'), String(e.message), { mode: 0o600 });
        } finally {
          if (shellId) { try { await client.call('signal', { sessionId: shellId, signal: 'HUP' }); } catch {} }
          await wait(350);
          try { await client?.call('shutdown'); } catch {}
          app.quit();
        }
      }
      if (manifest.development && labArg && process.argv.includes('--lab-paste-smoke')) {
        const lab = app.getPath('userData'), wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        let fixtureId, output = '', timer;
        const record = data => fs.writeFileSync(path.join(lab, 'paste-smoke.json'), JSON.stringify(data, null, 2), { mode: 0o600 });
        const collect = e => { output = (output + e.data.toString('utf8')).slice(-65536); };
        try {
          if (!client) throw Error('Paste smoke has no authenticated keeper.');
          client.on('data', collect);
          fixtureId = (await client.call('spawn', { kind: 'shell', argv: ['/bin/sh', '-l'], cwd: lab, env: {}, origin: { by: 'terminal', taskId: null }, cols: 100, rows: 30, reveal: true })).sessionId;
          await refresh();
          for (let i = 0; i < 40 && (active !== fixtureId || !channel); i++) await wait(100);
          if (active !== fixtureId || !channel) throw Error('Disposable paste tab did not attach.');
          window.focus();
          const write = data => window.webContents.executeJavaScript(`window.terminal.write(${JSON.stringify({ sessionId: fixtureId, data })})`);
          async function prove(payload, marker, phase) {
            output = '';
            const code = String.raw`import sys,tty,termios;o=termios.tcgetattr(0);tty.setraw(0);print("\r\n${marker}_READY\r",flush=True);d=sys.stdin.buffer.read(${Buffer.byteLength(payload)});termios.tcsetattr(0,termios.TCSANOW,o);print("\n${marker}_OK\n" if d.hex()=="${Buffer.from(payload).toString('hex')}" else "\n${marker}_BAD\n",flush=True)`;
            // Fixed reader in this fixture's own shell, entered through renderer IPC.
            for (const ch of `/usr/bin/python3 -c '${code}'\r`) { const result = await write(ch); if (!result?.ok) throw Error(result?.error || 'Fixture reader input refused.'); }
            for (let i = 0; i < 50 && !output.includes(`\r\n${marker}_READY\r\n`); i++) await wait(100);
            if (!output.includes(`\r\n${marker}_READY\r\n`)) throw Error('Fixture reader did not become ready.');
            record({ phase, singleLine: phase === 'awaiting-multiline-approval' ? true : null, ownTemporaryHome: true });
            const result = await Promise.race([write(payload), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Paste review was not completed.')), 600000); })]);
            clearTimeout(timer);
            if (!result?.ok) throw Error(result?.error || 'Fixture paste refused.');
            for (let i = 0; i < 50 && !output.includes(`\r\n${marker}_OK\r\n`); i++) await wait(100);
            if (!output.includes(`\r\n${marker}_OK\r\n`)) throw Error('Exact paste bytes were not observed by the reader.');
          }
          await prove('\x1b[200~plain single-line paste\x1b[201~', 'PF_SINGLE_PASTE', 'single-line');
          if (!process.argv.includes('--lab-paste-single-only')) await prove('\x1b[200~fixture line one\nfixture line two\x1b[201~', 'PF_MULTI_PASTE', 'awaiting-multiline-approval');
          record({ ok: true, packaged: app.isPackaged, singleLineBracketedBytesExact: true, multilineNativeReviewBytesExact: !process.argv.includes('--lab-paste-single-only'), ownTemporaryHome: true, liveUserSessionsTouched: false });
        } catch (e) { record({ ok: false, error: e.message, liveUserSessionsTouched: false }); }
        finally {
          clearTimeout(timer); client?.off('data', collect);
          if (fixtureId) { try { await client.call('signal', { sessionId: fixtureId, signal: 'HUP' }); } catch {} }
          await wait(350); try { await client?.call('shutdown'); } catch {} app.quit();
        }
      }
      if (manifest.development && labArg && process.argv.includes('--lab-smoke')) {
        let fixtureId;
        try {
          if (!client) throw Error('Packaged smoke has no authenticated keeper.');
          let output = '';
          const collect = e => { output = (output + e.data.toString('utf8')).slice(-65536); };
          client.on('data', collect);
          const created = await client.call('spawn', { kind: 'shell', argv: ['/bin/sh', '-l'], cwd: app.getPath('userData'), env: {}, origin: { by: 'terminal', taskId: null }, cols: 100, rows: 30, reveal: true });
          fixtureId = created.sessionId; await refresh();
          for (let i = 0; i < 40 && (!active || !channel); i++) await new Promise(r => setTimeout(r, 100));
          if (active !== fixtureId || !channel) throw Error('Renderer did not attach the disposable tab.');
          window.focus();
          const command = "printf '\\nPF_PACKAGED_RECEIPT\\n'\r";
          for (const character of command) {
            const result = await window.webContents.executeJavaScript(`window.terminal.write(${JSON.stringify({ sessionId: fixtureId, data: character })})`);
            if (result?.error || !result?.ok) throw Error(result?.error || 'Renderer input was refused.');
          }
          for (let i = 0; i < 50 && !output.includes('\r\nPF_PACKAGED_RECEIPT\r\n'); i++) await new Promise(r => setTimeout(r, 100));
          if (!output.includes('\r\nPF_PACKAGED_RECEIPT\r\n')) throw Error('Exact shell receipt was not observed.');
          await refresh();
          await new Promise(r => setTimeout(r, 300));
          const visible = await window.webContents.executeJavaScript("Boolean(document.querySelector('.xterm-screen')) && !document.getElementById('terminal').hidden && !document.getElementById('terminal-view').hidden && document.querySelectorAll('[data-tab-id]').length === 1");
          if (!visible) throw Error('Terminal renderer is absent.');
          const screenshot = await window.webContents.capturePage();
          fs.writeFileSync(path.join(app.getPath('userData'), 'packaged-smoke.png'), screenshot.toPNG(), { mode: 0o600 });
          fs.writeFileSync(path.join(app.getPath('userData'), 'packaged-smoke.json'), JSON.stringify({ packaged: app.isPackaged, development: true, nativeAuditTokenConnection: true, realPTY: true, rendererInputBridge: true, exactReceipt: true, terminalVisible: visible, liveUserSessionsTouched: false }, null, 2), { mode: 0o600 });
          client.off('data', collect);
        } catch (e) {
          fs.writeFileSync(path.join(app.getPath('userData'), 'packaged-smoke.json'), JSON.stringify({ ok: false, error: e.message }), { mode: 0o600 });
        } finally {
          if (fixtureId) { try { await client.call('signal', { sessionId: fixtureId, signal: 'HUP' }); } catch {} }
          await new Promise(r => setTimeout(r, 350));
          try { await client?.call('shutdown'); } catch {}
          app.quit();
        }
      }
    });
  }
}
