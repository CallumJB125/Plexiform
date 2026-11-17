'use strict';
// Real file reader/saver in an owned temporary Git project; mock terminal only.
const path = require('node:path'), fs = require('node:fs/promises'), os = require('node:os'), assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process'), { pathToFileURL } = require('node:url');
const { chromium } = require('playwright'), { createProjectReader } = require('../project');
(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-ide-browser-'));
  const reader = createProjectReader();
  let browser, delayRead = false, readStarted, finishRead;
  try {
    execFileSync('/usr/bin/git', ['-C', root, 'init', '-q']);
    await fs.mkdir(path.join(root, 'src'));
    const main = path.join(root, 'src/main.js');
    await fs.writeFile(main, 'export const value = 1;\n'); await fs.writeFile(path.join(root, 'src/other.js'), 'export const other = true;\n');
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLEXIFORM_TEST_BROWSER || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, offline: true }), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.exposeFunction('projectFixture', async value => {
      try {
        if (value.action === 'file') { const file = await reader.read(value.token, value.fileId); if (delayRead) { readStarted(); await new Promise(resolve => finishRead = resolve); } return { file }; }
        if (value.action === 'save') return { saved: await reader.save(value.editToken, value.revision, value.content) };
        if (value.action === 'release') return { ok: reader.release(value.editToken) };
        return { project: await reader.snapshot(root, { query: value.query || '' }) };
      } catch (error) { return { error: error.message }; }
    });
    await page.addInitScript(({ root }) => {
      window.fixtureCalls = []; window.fixtureEvents = {};
      const sessions = ['second', 'first'].map(id => ({ sessionId: id, pid: 123, kind: 'codex', cwd: root, state: 'running', startedAt: new Date().toISOString() }));
      window.terminal = { ready: async () => ({ connected: true, sessions, rows: [], handoffs: [], notes: [] }),
        select: async id => { fixtureCalls.push({ op: 'select', id }); fixtureEvents.data({ sessionId: id, data: btoa('Codex fixture agent ready\r\n') }); return { ok: true }; },
        resize: async () => ({ ok: true }), write: async value => { fixtureCalls.push({ op: 'write', value }); return { ok: true }; },
        project: value => window.projectFixture(value), drafts: async value => { fixtureCalls.push({ op: 'drafts', ...value }); return { ok: true }; },
        onData: cb => fixtureEvents.data = cb, onState: cb => fixtureEvents.state = cb, onNotice: cb => fixtureEvents.notice = cb, onOpen: cb => fixtureEvents.open = cb,
      };
    }, { root });
    await page.goto(pathToFileURL(path.resolve(__dirname, '../renderer/index.html')).href);
    await page.waitForSelector('.xterm-screen');
    await page.evaluate(() => window.originalTerminal = document.querySelector('.xterm'));
    const selects = await page.evaluate(() => fixtureCalls.filter(c => c.op === 'select').length);
    await page.locator('#mode-project').click(); await page.locator('.project-file').first().waitFor();
    assert(await page.locator('#terminal-view').isVisible());
    const geometry = await page.evaluate(() => ({ files: document.querySelector('#project-view').getBoundingClientRect().right, terminal: document.querySelector('#terminal-view').getBoundingClientRect().left }));
    assert(geometry.files <= geometry.terminal, 'IDE has editor and live terminal alongside one another');
    await page.locator('.project-file').filter({ hasText: 'src/main.js' }).click(); await page.locator('.cm-content').waitFor();
    const edit = async text => { await page.locator('.cm-content').click(); await page.keyboard.press('Meta+a'); await page.keyboard.insertText(text); };
    const source = () => page.locator('.cm-content').textContent();
    const writesBefore = await page.evaluate(() => fixtureCalls.filter(c => c.op === 'write').length);
    await edit('export const value = 2;\n');
    await page.keyboard.press('Meta+z'); assert.match(await source(), /value = 1/);
    await page.keyboard.press('Meta+Shift+z'); assert.match(await source(), /value = 2/);
    assert.match(await page.locator('#editor-status').textContent(), /Unsaved/);
    await page.keyboard.press('Meta+s'); await page.waitForFunction(() => document.querySelector('#editor-status').textContent === 'Saved');
    assert.equal(await fs.readFile(main, 'utf8'), 'export const value = 2;\n');
    assert.equal(await page.evaluate(() => fixtureCalls.filter(c => c.op === 'write').length), writesBefore, 'editor typing and save never become terminal input');
    delayRead = true; const started = new Promise(resolve => readStarted = resolve);
    await page.locator('#editor-reload').click(); await started;
    await edit('export const duringReload = true;\n'); delayRead = false; finishRead();
    await page.waitForFunction(() => document.querySelector('#editor-status').textContent.includes('Reload paused'));
    assert.match(await source(), /duringReload/);
    await edit('export const value = 3;\n');
    await page.locator('.project-file').filter({ hasText: 'src/other.js' }).click();
    await page.locator('[role=tab]').filter({ hasText: 'main.js' }).click(); assert.match(await source(), /value = 3/);
    await page.locator('#mode-terminal').click(); await page.locator('#mode-project').click();
    assert.match(await source(), /value = 3/);
    assert(await page.evaluate(() => originalTerminal === document.querySelector('.xterm')));
    assert.equal(await page.evaluate(() => fixtureCalls.filter(c => c.op === 'select').length), selects, 'layout toggle never reattaches the agent');
    await page.locator('#terminal .xterm-helper-textarea').focus(); await page.keyboard.insertText('agent prompt');
    assert(await page.evaluate(() => fixtureCalls.some(c => c.op === 'write' && c.value.sessionId === 'first' && c.value.data.includes('agent prompt'))));
    await fs.writeFile(main, 'export const fromAgent = true;\n');
    await page.locator('#editor-save').click(); await page.waitForFunction(() => document.querySelector('#editor-status').textContent.includes('changed on disk'));
    assert.equal(await fs.readFile(main, 'utf8'), 'export const fromAgent = true;\n'); assert.match(await source(), /value = 3/);
    await page.locator('#editor-reload').click(); await page.locator('#editor-keep').click(); assert.match(await source(), /value = 3/);
    await page.locator('[data-tab-id=second]').click(); await page.waitForFunction(() => document.querySelector('#project-name').textContent !== 'Project');
    await page.locator('[data-tab-id=first]').click(); await page.waitForFunction(() => document.querySelector('.cm-content')?.textContent.includes('value = 3'));
    await page.locator('#editor-reload').click(); await page.locator('#editor-confirm-reload').click();
    await page.waitForFunction(() => document.querySelector('.cm-content')?.textContent.includes('fromAgent'));
    await edit('export const unsaved = true;\n');
    await page.locator('[aria-label="Close src/main.js"]').click(); assert(await page.locator('#editor-confirm').isVisible());
    await page.locator('#editor-confirm-reload').click();
    assert.equal(await page.locator('[role=tab]').filter({ hasText: 'main.js' }).count(), 0);
    assert.equal(await page.evaluate(() => fixtureCalls.filter(c => c.op === 'drafts').at(-1).count), 0);
    await page.locator('.project-file').filter({ hasText: 'src/main.js' }).click();
    await page.waitForFunction(() => document.querySelector('#project-file-name').textContent === 'src/main.js');
    if (process.env.PLEXIFORM_TEST_OUTPUT) { await page.emulateMedia({ colorScheme: 'dark' }); await fs.mkdir(process.env.PLEXIFORM_TEST_OUTPUT, { recursive: true }); await page.screenshot({ path: path.join(process.env.PLEXIFORM_TEST_OUTPUT, 'ide-layout-fixture.png') }); }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ editableCode:true, actualDiskSave:true, fileTabs:true, sameAgentTerminal:true, terminalInputInIDE:true, editorDoesNotTypeIntoAgent:true, draftSurvivesLayoutAndSessionSwitch:true, externalChangeRefused:true, reloadAndDiscardExplicit:true, liveUserFilesTouched:false }, null, 2));
  } finally { await browser?.close(); await fs.rm(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
