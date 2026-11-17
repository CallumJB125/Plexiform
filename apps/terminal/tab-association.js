'use strict';
// Read-only display association: a provider process must be in a live keeper
// tab's process tree. This never grants input/control or matches by directory.
const { execFile } = require('node:child_process');
const MAX_BYTES = 768 * 1024, MAX_PROCESSES = 10000, MAX_DEPTH = 24;
const pid = value => Number.isSafeInteger(value) && value > 1 && value <= 0x7fffffff;
const tty = value => /^\/dev\/ttys\d{1,4}$/.test(value || '') ? value : null;

function parseProcessSnapshot(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) return null;
  const lines = text.split('\n').filter(line => line.trim());
  if (lines.length > MAX_PROCESSES) return null;
  const processes = new Map();
  for (const line of lines) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*$/.exec(line);
    if (!match) return null;
    const id = Number(match[1]), parent = Number(match[2]), startedAt = Date.parse(`${match[4]} UTC`);
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(parent) || parent < 0 || !Number.isFinite(startedAt) || processes.has(id)) return null;
    processes.set(id, { pid: id, ppid: parent, tty: tty(`/dev/${match[3]}`), startedAt });
  }
  return processes;
}

function readProcessSnapshot({ run = execFile } = {}) {
  return new Promise(resolve => {
    // Fixed columns only: never command arguments, environment or transcripts.
    try { run('/bin/ps', ['-axo', 'pid=,ppid=,tty=,lstart='], { encoding: 'utf8', timeout: 800, maxBuffer: MAX_BYTES, env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', TZ: 'UTC' } }, (error, stdout) => resolve(error ? null : parseProcessSnapshot(stdout))); } // privacy-flow: terminal-agent-association
    catch { resolve(null); }
  });
}

function mapTabs(rows, sessions, processes, { now = Date.now() } = {}) {
  const out = new Map();
  if (!Array.isArray(rows) || !Array.isArray(sessions) || !(processes instanceof Map) || !Number.isFinite(now)) return out;
  const roots = new Map(), repeated = new Set(), sessionIds = new Set();
  for (const tab of sessions.slice(0, 128)) {
    if (!tab || tab.state !== 'running' || !pid(tab.pid) || typeof tab.sessionId !== 'string') continue;
    if (roots.has(tab.pid) || sessionIds.has(tab.sessionId)) { repeated.add(tab.pid); if (sessionIds.has(tab.sessionId)) for (const [id, value] of roots) if (value.sessionId === tab.sessionId) repeated.add(id); }
    roots.set(tab.pid, tab); sessionIds.add(tab.sessionId);
  }
  const eligible = rows.slice(0, 200).filter(row => row && typeof row.id === 'string' && pid(row.pid) && !row.remote && !row.device && !/(?:^|\|)remote:/.test(row.key || '')
    && ['claude', 'codex', 'gemini', 'hermes'].includes(row.provider)
    && (!row.hostApp || row.hostApp === 'Plexiform Terminal'));
  const counts = new Map(); for (const row of eligible) counts.set(row.pid, (counts.get(row.pid) || 0) + 1);
  for (const row of eligible) {
    if (counts.get(row.pid) !== 1 || !Number.isFinite(row.age_ms) || row.age_ms < 0) continue;
    const provider = processes.get(row.pid), observedAt = now - row.age_ms;
    // lstart has one-second precision. An old waiting hook stays valid while
    // its process lives; a process born after that hook is a reused PID.
    if (!provider || !Number.isFinite(provider.startedAt) || provider.startedAt > observedAt + 1000) continue;
    const seen = new Set(); let current = provider;
    for (let depth = 0; current && pid(current.pid) && depth < MAX_DEPTH && !seen.has(current.pid); depth++) {
      seen.add(current.pid);
      const tab = roots.get(current.pid);
      if (tab) {
        const tabStart = Date.parse(tab.startedAt || ''), tabTty = tty(tab.tty);
        if (!repeated.has(tab.pid) && tabTty && Number.isFinite(tabStart) && tabStart <= observedAt + 1000 && Math.abs(current.startedAt - tabStart) <= 2000
          && (!current.tty || current.tty === tabTty) && (!provider.tty || provider.tty === tabTty)) out.set(row.id, tab.sessionId);
        break;
      }
      const parent = processes.get(current.ppid);
      if (parent && parent.startedAt > current.startedAt + 1000) break;
      current = parent;
    }
  }
  // The current renderer has one provider row per keeper tab. Two live
  // providers in one shell must remain visible separately, never collapse
  // behind whichever row happened to be read last.
  const owners = new Map();
  for (const tabId of out.values()) owners.set(tabId, (owners.get(tabId) || 0) + 1);
  for (const [rowId, tabId] of out) if (owners.get(tabId) > 1) out.delete(rowId);
  return out;
}

async function associateTabs(rows, sessions, { readProcesses = readProcessSnapshot, now = Date.now } = {}) {
  // Capture time with the metadata ages before the asynchronous process read.
  const at = now();
  try { return mapTabs(rows, sessions, await readProcesses(), { now: at }); } catch { return new Map(); }
}

module.exports = { associateTabs, mapTabs, readProcessSnapshot, parseProcessSnapshot };
