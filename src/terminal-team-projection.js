'use strict';
// Private, read-only cache. No routes or actions cross this boundary.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createSessionDirectory } = require('./session-directory');
const { clean } = require('./work-capture');

function createTerminalTeamProjection({ live, file, now = Date.now, everyMs = 30_000 }) {
  let epoch = crypto.randomUUID(), revision = 0, generation = 0, current = null;
  let timer, off, closed = false;
  const directory = createSessionDirectory({ now });
  const label = (v, n = 80) => typeof v === 'string' ? clean(v, n).replace(/\x1b|[<>]/g, '') : '';
  function write(state, teams = [], partial = false) {
    const value = { version: 1, accountEpoch: epoch, revision: ++revision, producedAt: now(), state, readOnly: true, partial, teams };
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, file);
    } catch { try { fs.unlinkSync(tmp); } catch {} }
  }
  function invalidate() {
    generation++; current = null; epoch = crypto.randomUUID();
    write('unknown');
  }
  async function refresh() {
    if (closed) return;
    const hub = live.current();
    if (hub !== current) { invalidate(); current = hub; }
    const g = ++generation, viewer = hub?.viewer?.();
    if (!hub || !viewer) { write('unknown'); return; }
    const valid = () => !closed && generation === g && live.current() === hub && hub.viewer()?.id === viewer.id;
    // Clear old authorization before an asynchronous membership/share refresh.
    write('unknown');
    try {
      const got = await hub.passiveSessions(viewer);
      if (!valid()) return;
      const teams = [];
      for (const t of (Array.isArray(got?.teams) ? got.teams : []).slice(0, 4)) {
        if (typeof t?.id !== 'string') continue;
        const key = directory.publicId(['team', t.id]);
        const model = directory.team({ team: { id: t.id, key, name: label(t.name) }, viewer, member: true, hubEntries: (Array.isArray(t.entries) ? t.entries : []).slice(0, 200) });
        teams.push({ id: key, name: label(t.name), sessions: model.entries.slice(0, 200).map(e => ({
          id: e.id, participant: { name: label(e.owner.name), self: e.owner.self },
          provider: { id: label(e.provider.id, 40), label: label(e.provider.label, 120) },
          status: label(e.state), bucket: e.bucket, project: null, branch: null,
          observedAt: e.observedAt, freshness: e.freshness, ageMs: e.ageMs,
          capabilities: { discovery: true, telemetry: true, receive: false, reply: false, resume: false, steer: false, interrupt: false, remoteControl: false }
        })) });
      }
      if (valid()) write(got.partial ? 'stale' : 'connected', teams, got.partial === true);
    } catch { if (valid()) write('stale'); }
  }
  function start() {
    if (closed || timer) return;
    invalidate();
    off = live.onChange(() => { invalidate(); void refresh(); });
    timer = setInterval(() => { void refresh(); }, everyMs); timer.unref?.();
    void refresh();
  }
  function close() { closed = true; generation++; clearInterval(timer); off?.(); write('unknown'); }
  return { start, refresh, invalidate, close };
}
module.exports = { createTerminalTeamProjection };
