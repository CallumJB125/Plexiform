'use strict';
// Isolated source UI regression. Mock bridge only; no live keeper, account,
// provider or app connection. It does not exercise the installed app.
const path = require('node:path'), fs = require('node:fs/promises'), assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url'); const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLEXIFORM_TEST_BROWSER || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, offline: true });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      window.fixtureCalls = []; window.fixtureEvents = {}; window.fixtureDelay = false; window.fixtureProjectError = false;
      const sessions = ['second', 'first'].map((id, i) => ({ sessionId: id, pid: 100 + i, kind: 'shell', cwd: '/fixture/' + id, projectScope: id, state: 'running', startedAt: new Date(Date.now() - i * 1000).toISOString() }));
      const row = { id: 'provider', provider: 'codex', tool: 'Codex', project: 'Terminal repair', projectScope: 'first', tabId: 'first', bucket: 'working', doing: 'Verifying', age_ms: 0, since_ms: 0, handle: 'codex-fixture-ab12', communication: { notes: true }, tasks: { done: 2, created: 4 } };
      window.fixtureState = { connected: true, sessions, rows: [row,
        { ...row, id: 'peer', tabId: null, handle: 'codex-peer-ab12', doing: 'Running tests', communication: { notes: true, rosterCurrent: true } },
        { ...row, id: 'stale', tabId: null, handle: 'codex-stale-ab12', age_ms: 20 * 60000, doing: 'Old activity', communication: { notes: true, rosterCurrent: true } },
        { ...row, id: 'unrelated', tabId: null, handle: 'codex-unrelated-ab12', projectScope: 'another-checkout' },
      ], bus: { enabled: true, halted: false, peers: 2 }, handoffs: [], notes: [{ from: 'codex-fixture-ab12', to: 'claude-fixture-ab12', ago_ms: 0 }] };
      window.terminal = {
        ready: async () => fixtureState,
        select: async id => { fixtureCalls.push({ op: 'select', id }); if (window.fixtureSelectDelay) await new Promise(resolve => window.finishFixtureSelect = resolve); window.fixtureSelected = id; fixtureEvents.data({ sessionId: id, data: btoa('retained terminal output\r\n') }); return { ok: true }; },
        write: async value => { fixtureCalls.push({ op: 'write', value }); return { ok: true }; }, resize: async () => ({ ok: true }),
        onData: cb => fixtureEvents.data = cb, onState: cb => fixtureEvents.state = cb, onNotice: cb => fixtureEvents.notice = cb, onOpen: cb => fixtureEvents.open = cb,
        project: async value => {
          fixtureCalls.push({ op: 'project', value });
          if (value.sessionId !== window.fixtureSelected) throw Error('Project read preceded session selection');
          if (fixtureProjectError) return { error: 'Choose a local project folder.' };
          if (value.action === 'file') {
            if (fixtureDelay) return new Promise(resolve => window.finishFixtureFile = () => resolve({ file: { id: value.fileId, path: 'one.js', content: 'STALE_FIRST_PROJECT', diff: '+stale' } }));
            return { file: { id: value.fileId, path: 'one.js', content: '<img src=x onerror="window.INJECTED=true">\nconst answer = 42;', diff: 'WORKING CHANGES\n+const answer = 42;', capturedAt: Date.now() } };
          }
          if (value.query === 'slow') await new Promise(resolve => window.finishFixtureSearch = resolve);
          if (value.query === 'beyond') return { project: { token: value.sessionId, scope: value.sessionId, name: value.sessionId + ' project', folder: '/fixture/' + value.sessionId, branch: 'main', changed: 1, totalFiles: 1833, matchingFiles: 1, files: [{ id: 'beyond', path: 'beyond-limit.js', state: '' }], capturedAt: Date.now() } };
          return { project: { token: value.sessionId, scope: window.fixtureOtherProject ? 'another-checkout' : value.sessionId, name: value.sessionId + ' project', folder: '/fixture/' + value.sessionId, branch: 'main', changed: 1, totalFiles: 2, capturedAt: Date.now(), files: [{ id: 'one', path: 'one.js', state: 'M' }, { id: 'two', path: 'src/two.js', state: '' }] } };
        },
      };
    });
    await page.goto(pathToFileURL(path.resolve(__dirname, '../renderer/index.html')).href);
    await page.waitForSelector('.xterm-screen');
    const selections = await page.evaluate(() => fixtureCalls.filter(c => c.op === 'select').length);
    await page.evaluate(() => window.originalTerminal = document.querySelector('.xterm'));
    await page.locator('#mode-project').click(); await page.locator('.project-file').first().waitFor();
    assert.equal(await page.locator('#project-name').textContent(), 'first project');
    await page.locator('#project-search').fill('slow'); await page.waitForFunction(() => typeof finishFixtureSearch === 'function');
    await page.locator('#project-search').fill('beyond'); await page.evaluate(() => finishFixtureSearch());
    await page.waitForFunction(() => document.querySelector('.project-file')?.title === 'beyond-limit.js');
    assert.match(await page.locator('#project-summary').textContent(), /1833 files.*1 match/);
    await page.locator('#project-search').fill(''); await page.waitForFunction(() => document.querySelectorAll('.project-file').length === 2);
    await page.locator('.project-file').first().click(); await page.waitForFunction(() => document.querySelector('.cm-content')?.textContent.includes('answer = 42'));
    assert.equal(await page.locator('#project-editor img').count(), 0); assert.equal(await page.evaluate(() => window.INJECTED), undefined);
    await page.locator('#project-diff').click(); assert.match(await page.locator('#project-code').textContent(), /WORKING CHANGES/);
    await page.locator('#toggle-rail').click();
    assert.match(await page.locator('#rail').textContent(), /2 of 4 reported tasks done/);
    assert.match(await page.locator('#rail').textContent(), /notes available/); assert.match(await page.locator('#rail').textContent(), /read receipt not recorded/);
    assert.equal(await page.locator('.project-agent').count(), 2, 'same-name unrelated checkouts and the selected agent are excluded');
    assert.match(await page.locator('[data-peer-id="peer"]').textContent(), /Running tests.*Notes connected/);
    assert.match(await page.locator('[data-peer-id="stale"]').textContent(), /Last reported: Old activity.*stale.*Activity only/);
    await page.evaluate(() => { fixtureState.rows.find(r => r.id === 'peer').doing = 'Asked you a question'; fixtureState.rows.find(r => r.id === 'peer').bucket = 'needs'; fixtureEvents.state(fixtureState); });
    assert.match(await page.locator('[data-peer-id="peer"]').textContent(), /Asked you a question/);
    await page.evaluate(() => fixtureOtherProject = true); await page.locator('#project-open').click();
    await page.waitForFunction(() => document.querySelector('[data-peer-id="unrelated"]'));
    assert.equal(await page.locator('[data-peer-id="peer"]').count(), 0, 'native project changes re-scope the agent list');
    await page.evaluate(() => fixtureOtherProject = false); await page.locator('#project-refresh').click();
    await page.waitForFunction(() => document.querySelector('[data-peer-id="peer"]'));
    if (process.env.PLEXIFORM_TEST_OUTPUT) { await fs.mkdir(process.env.PLEXIFORM_TEST_OUTPUT, { recursive: true }); await page.screenshot({ path: path.join(process.env.PLEXIFORM_TEST_OUTPUT, 'project-agents-fixture.png') }); }
    await page.locator('#agent-resizer').focus(); await page.keyboard.press('Home'); assert.equal(await page.locator('#agent-resizer').getAttribute('aria-valuenow'), '300');
    await page.locator('#mode-terminal').click();
    assert.equal(await page.locator('.project-agent').count(), 2, 'the project agent list stays available in Terminal mode');
    assert(await page.evaluate(() => originalTerminal === document.querySelector('.xterm')), 'view switches retain the actual terminal instance');
    assert.equal(await page.evaluate(() => fixtureCalls.filter(c => c.op === 'select').length), selections, 'view switches do not reattach or replay a session');
    await page.locator('#mode-project').click(); await page.locator('.project-file').first().click(); await page.locator('#project-diff').click(); await page.waitForFunction(() => document.querySelector('#project-code').textContent.includes('WORKING CHANGES'));
    await page.evaluate(() => fixtureProjectError = true); await page.locator('#project-open').click();
    await page.waitForFunction(() => document.querySelector('#project-summary').textContent === 'Choose a local project folder.');
    assert(!await page.locator('#notice').isVisible(), 'project errors stay inline');
    assert.match(await page.locator('#project-footer').textContent(), /editor drafts kept/);
    await page.evaluate(() => fixtureProjectError = false); await page.locator('#project-refresh').click();
    await page.waitForFunction(() => document.querySelector('#project-summary').textContent.includes('2 files'));
    assert(!await page.locator('#notice').isVisible(), 'successful refresh leaves no stale project notice');
    await page.evaluate(() => fixtureDelay = true); await page.locator('#editor-reload').click(); await page.waitForFunction(() => typeof finishFixtureFile === 'function');
    await page.evaluate(() => fixtureSelectDelay = true);
    await page.locator('.srow').filter({ hasText: 'second' }).click();
    await page.waitForFunction(() => typeof finishFixtureSelect === 'function');
    assert.equal(await page.evaluate(() => fixtureCalls.filter(c => c.op === 'project' && c.value.sessionId === 'second').length), 0, 'project reads wait for keeper selection');
    await page.evaluate(() => { fixtureSelectDelay = false; finishFixtureSelect(); });
    await page.waitForFunction(() => document.querySelector('#project-name').textContent === 'second project');
    await page.evaluate(() => finishFixtureFile()); assert(!await page.locator('#project-code').textContent().then(t => t.includes('STALE_FIRST_PROJECT')), 'late file reads never cross session selection');
    await page.evaluate(() => fixtureEvents.open({ sessionId: 'first' }));
    await page.waitForFunction(() => document.querySelector('#mode-terminal').getAttribute('aria-pressed') === 'true');
    assert(await page.locator('#terminal-view').isVisible(), 'widget-open switches back to the actual terminal');
    await page.locator('#mode-project').click(); await page.setViewportSize({ width: 900, height: 650 });
    assert(!await page.locator('#rail').isVisible());
    const geometry = await page.evaluate(() => ({ width: innerWidth, right: document.querySelector('#project-view').getBoundingClientRect().right, scroll: document.documentElement.scrollWidth }));
    assert(geometry.right <= geometry.width + 1 && geometry.scroll <= geometry.width, 'compact project view stays inside the window');
    await page.setViewportSize({ width: 1440, height: 900 }); await page.locator('#toggle-rail').click();
    const writesBeforeInspect = await page.evaluate(() => fixtureCalls.filter(c => c.op === 'write').length);
    await page.locator('[data-peer-id="peer"]').click();
    assert.equal(await page.locator('#session-ext').isVisible(), true, 'unbound peers open their read-only report');
    assert.equal(await page.evaluate(() => fixtureCalls.filter(c => c.op === 'write').length), writesBeforeInspect, 'inspecting a peer sends no terminal input');
    await page.evaluate(() => fixtureEvents.open({ sessionId: 'first' }));
    await page.evaluate(() => { fixtureState.rows = fixtureState.rows.filter(r => r.id !== 'peer'); fixtureEvents.state(fixtureState); });
    assert.equal(await page.locator('[data-peer-id="peer"]').count(), 0, 'departed agents disappear on the next state update');
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ projectFilesAndDiffs: true, projectErrorsInlineAndRecover: true, terminalInstancePreserved: true, noReattachOnViewSwitch: true, lateFileReplyDiscarded: true, fileTextNotMarkup: true, noteReceiptBoundary: true, optionalReportedPlan: true, keyboardRailResize: true, widgetReturnsToTerminal: true, compactLayout: true, projectPeersScoped: true, peerActivityUpdates: true, stalePeersLabelled: true, projectPickerRescopesPeers: true, peerInspectionReadOnly: true, departedPeersRemoved: true, liveSessionsAccessed: false }, null, 2));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
