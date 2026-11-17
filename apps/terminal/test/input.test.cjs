'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { requiresPasteReview, waitForPasteFocus } = require('../input');
test('single-line bracketed paste is ordinary text, with controls inspected inside one exact envelope', () => {
  for (const text of ['', 'hello world', 'Unicode café 👋', 'one\ttwo']) assert.equal(requiresPasteReview('\x1b[200~' + text + '\x1b[201~'), false);
  for (const text of ['\n', 'a\nb', 'a\rb', 'a\x03b', '\x1b[A', 'a\x1b[201~b', '\x1b[200~nested']) assert.equal(requiresPasteReview('\x1b[200~' + text + '\x1b[201~'), true);
  for (const text of ['\x1b[200~', '\x1b[201~', '\x1b[200~hello', 'hello\x1b[201~']) assert.equal(requiresPasteReview(text), true);
});
test('ordinary keys stay immediate and unwrapped multiline/control pastes retain review', () => {
  for (const key of ['x', '\r', '\x03', '\x1b[A', '\x1b[1;5D']) assert.equal(requiresPasteReview(key), false);
  for (const text of ['first\nsecond', 'x\x1by', 'line\rnext']) assert.equal(requiresPasteReview(text), true);
});
test('focus wait cancels on stale selection and times out without activating another window', async () => {
  let current = true, focused = false;
  setTimeout(() => { focused = true; }, 20);
  assert.equal(await waitForPasteFocus({ isCurrent: () => current, isFocused: () => focused, timeoutMs: 80 }), true);
  current = false; assert.equal(await waitForPasteFocus({ isCurrent: () => current, isFocused: () => true }), false);
  assert.equal(await waitForPasteFocus({ isCurrent: () => true, isFocused: () => false, timeoutMs: 20 }), false);
});
test('mouse/private key protocol is separate from clipboard text, including with bracketed paste disabled', () => {
  const { inputNeedsReview } = require('../input');
  for (const data of ['ordinary', '\r', '\x1b[A', '\x1b[<32;12;5M', '\x1b[<0;12;5m', '\x1b[97;5u']) {
    assert.equal(inputNeedsReview({ inputType: 'terminal', data }), false);
    if (data.includes('\x1b') || data.includes('\r')) {
      assert.equal(inputNeedsReview({ inputType: 'paste', data, pasteText: data }), true, 'identical clipboard control bytes remain reviewed');
      assert.equal(inputNeedsReview({ inputType: 'paste', data: '\x1b[200~' + data + '\x1b[201~', pasteText: data }), true);
    }
  }
  assert.equal(inputNeedsReview({ inputType: 'terminal', data: 'bulk\rtext' }), true, 'bulk multiline insertion is still reviewed without a clipboard event');
  assert.equal(inputNeedsReview({ inputType: 'paste', data: '\x1b[200~single line\x1b[201~', pasteText: 'single line' }), false);
  assert.equal(inputNeedsReview({ inputType: 'paste', data: '\x1b[200~first\rsecond\x1b[201~', pasteText: 'first\nsecond' }), true);
  assert.equal(inputNeedsReview({ inputType: 'paste', data: '\x1b[200~literal\x1b[201~', pasteText: '\x1b[200~literal\x1b[201~' }), true, 'raw clipboard markers cannot masquerade as xterm framing');
  assert.throws(() => inputNeedsReview({ inputType: 'paste', data: '\x1b[<0;2;3M', pasteText: 'safe' }), /do not match/);
  assert.throws(() => inputNeedsReview({ inputType: 'terminal', data: 'safe', pasteText: 'unsafe' }), /cannot claim/);
  assert.throws(() => inputNeedsReview({ inputType: 'unknown', data: 'safe' }), /Invalid/);
});
