'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTerminalTeamProjection } = require('../src/terminal-team-projection');

test('bounded private metadata, revocation, disconnect and late account replies', async () => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.terminal-team-test-'));
  const file = path.join(dir, 'terminal-team.json');
  let rows = [{ ref: 'RAW-ROUTE', team: { id: 'RAW-TEAM' }, owner: { id: 'OTHER', name: 'Alice\x1b[31m /Users/private/key' }, share: { explicit: true, scope: 'interact' }, provider: { id: 'codex', label: 'Codex' }, state: 'working', observed_at: 100, online: true, deliveries: [{ text: 'MESSAGE-BODY' }], nativeSessionId: 'NATIVE' }];
  let pending;
  const hub = { viewer: () => ({ id: 'ME' }), passiveSessions: async () => pending ? await pending : ({ teams: [{ id: 'RAW-TEAM', name: 'Team', entries: rows }] }) };
  let active = hub;
  const p = createTerminalTeamProjection({ live: { current: () => active }, file, now: () => 200 });
  const read = () => JSON.parse(fs.readFileSync(file));
  try {
    await p.refresh();
    assert.equal(read().state, 'connected');
    assert.equal(read().teams[0].sessions.length, 1);
    assert.equal(read().teams[0].sessions[0].capabilities.receive, false);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /RAW-|MESSAGE-BODY|NATIVE|\/Users|\u001b/);
    rows[0].share.revoked = true;
    await p.refresh();
    assert.equal(read().teams[0].sessions.length, 0);
    let resolve; pending = new Promise(r => { resolve = r; });
    const oldEpoch = read().accountEpoch;
    const inFlight = p.refresh();
    p.invalidate(); active = null;
    resolve({ teams: [{ id: 'RAW-TEAM', name: 'Team', entries: rows }] });
    await inFlight;
    assert.equal(read().state, 'unknown');
    assert.notEqual(read().accountEpoch, oldEpoch);
    assert.deepEqual(read().teams, []);
    await p.refresh();
    active = { viewer: hub.viewer, passiveSessions: async () => { throw Error('offline'); } };
    await p.refresh();
    assert.equal(read().state, 'stale');
    assert.deepEqual(read().teams, []);
  } finally { p.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
