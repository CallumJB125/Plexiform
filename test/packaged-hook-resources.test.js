'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { testTempDir } = require('./helpers/tmp');

test('external packaged hooks report Codex activity without the app source tree', t => {
  const root = testTempDir('pf-packaged-hooks-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resources = path.join(root, 'resources'), data = path.join(root, 'fixture-data');
  for (const dir of ['hooks', 'adapters']) fs.cpSync(path.join(__dirname, '..', dir), path.join(resources, dir), { recursive: true });
  assert.equal(fs.existsSync(path.join(resources, 'src')), false);
  const diagnostic = path.join(root, 'diagnostic.cjs');
  fs.writeFileSync(diagnostic, "process.on('uncaughtExceptionMonitor', error => require('node:fs').writeSync(2, error.stack));");
  const payload = { hook_event_name: 'UserPromptSubmit', session_id: 'fixture-packaged-session', turn_id: 'fixture-turn', cwd: root,
    tool_name: 'exec_command', tool_input: { command: 'PRIVATE_FIXTURE_COMMAND' } };
  const result = spawnSync(process.execPath, ['--require', diagnostic, path.join(resources, 'hooks/emit.js'), '--adapter', 'codex', '--lifecycle', 'UserPromptSubmit'], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 3000,
    env: { ...process.env, CLAUDE_TRAFFIC_LIGHT_HOME: data },
  });
  assert.ifError(result.error); assert.equal(result.status, 0, result.stderr);
  const files = fs.readdirSync(path.join(data, 'sessions')).filter(name => name.endsWith('.json'));
  assert.equal(files.length, 1, 'an external hook must emit activity, not silently exit on an import failure: ' + result.stderr);
  const text = fs.readFileSync(path.join(data, 'sessions', files[0]), 'utf8'), state = JSON.parse(text);
  assert.equal(state.sessionId, payload.session_id); assert.equal(state.signal, 'prompt-submit');
  assert.equal(text.includes('PRIVATE_FIXTURE_COMMAND'), false);
});
