'use strict';
// Focus through the keeper's existing control role, never through shell input.
const Client = require('../keeper-protocol/focus-client');
const Presence = require('../terminal-presence');
const APP = 'Plexiform Terminal';
const ttyOf = s => /^\/dev\/ttys\d{1,4}$/.test(s?.terminal?.tty || '') ? s.terminal.tty : null;
const pidOf = s => {
  const value = s?.source === 'codex' ? s.codexServerPid : s?.claudePid;
  return Number.isSafeInteger(Number(value)) && Number(value) > 1 ? Number(value) : null;
};
const handles = s => s?.hostApp ? s.hostApp === APP : s?.terminal?.env?.TERM_PROGRAM === 'PlexiformTerminal';

// The hook's tty alone can have been recycled. A current provider process must
// still descend from this keeper tab's process, independently of its folder.
async function belongs(pid, ancestor, exec, cancelled) {
  const seen = new Set();
  for (let depth = 0; depth < 24 && pid > 1 && !seen.has(pid); depth++) {
    if (cancelled?.()) return false;
    if (pid === ancestor) return true;
    seen.add(pid);
    const r = await exec('/bin/ps', ['-o', 'ppid=', '-p', String(pid)]);
    if (!r.ok || !/^\s*\d+\s*$/.test(r.stdout)) return false;
    pid = Number(r.stdout.trim());
  }
  return false;
}

module.exports = {
  id: 'plexiform-terminal', app: APP,
  canHandle: (s, ctx) => ctx.platform === 'darwin' && handles(s),
  async focus(s, ctx) {
    const tty = ttyOf(s), pid = pidOf(s);
    if (!tty || !pid) return { ok: false, reason: 'missing terminal identity', note: 'This session has no exact terminal identity. Resume it in Plexiform Terminal to reconnect its hook.' };
    let client;
    try {
      client = (ctx.keeperFocusConnect || Client.connect)({ timeoutMs: () => Math.min(5000, ctx.remaining?.() ?? 5000) });
      const hello = await client.call('hello', { minor: 0, app: 'plexiform', version: '1.0.2' });
      if (hello.welcome?.role !== 'control' || !hello.welcome.caps?.includes('focus-receipt-v1')) throw Object.assign(new Error('Keeper refused focus control.'), { code: 'UNVERIFIED' });
      const found = await client.call('byTty', { tty });
      const at = Date.parse(s.updatedAt || ''), tabAt = Date.parse(found.startedAt || '');
      if (!/^[0-9a-f-]{36}$/.test(found.sessionId || '') || found.tty !== tty || found.state !== 'running' || !Number.isSafeInteger(found.pid) || found.pid <= 1 || !Number.isFinite(at) || !Number.isFinite(tabAt) || at < tabAt || !(await belongs(pid, found.pid, ctx.exec, ctx.isCancelled))) return { ok: false, reason: 'no match', note: 'That session is no longer attached to this Plexiform Terminal tab. Nothing was switched.' };
      if (ctx.isCancelled?.()) return { ok: false, reason: 'superseded by a newer jump' };
      const tuple = { sessionId: found.sessionId, tty, pid: found.pid, startedAt: found.startedAt };
      let shown;
      try { shown = await client.call('reveal', tuple); } catch (error) {
        if (error.code !== 'TERMINAL_DIDNT_START' || ctx.isCancelled?.()) throw error;
        // Keeper still owns this exact live tab, but its window is closed.
        // Reopen only the installed app and require a fresh shown receipt.
        const presence = await (ctx.terminalPresence || Presence.detect)({ fresh: true });
        if (!presence.app?.path || ctx.isCancelled?.()) throw error;
        const opened = await ctx.exec('/usr/bin/open', ['-a', presence.app.path]);
        if (!opened.ok) throw error;
        for (let attempt = 0; attempt < 12 && (ctx.remaining?.() ?? 1000) > 250 && !ctx.isCancelled?.(); attempt++) {
          await new Promise(resolve => setTimeout(resolve, 150));
          try { shown = await client.call('reveal', tuple); break; } catch (retry) { if (retry.code !== 'TERMINAL_DIDNT_START') throw retry; }
        }
      }
      if (shown?.sessionId !== found.sessionId || shown.shown !== true) return { ok: false, reason: 'unconfirmed', note: 'Plexiform Terminal did not confirm the requested tab.' };
      return { ok: true, exact: true, app: APP };
    } catch (error) {
      return { ok: false, reason: error.code === 'NOT_FOUND' ? 'no match' : 'terminal unavailable', note: error.code === 'NOT_FOUND' ? 'That terminal session has ended or moved. Nothing was switched.' : error.code === 'UNVERIFIED' ? 'Plexiform Terminal needs the current focus-capable Session Keeper. Update and reopen Terminal, then try again.' : 'Plexiform Terminal could not confirm the selected tab. Reopen it and try again.' };
    } finally { client?.close(); }
  },
};
