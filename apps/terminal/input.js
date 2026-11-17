'use strict';
const OPEN = '\x1b[200~', CLOSE = '\x1b[201~';
const CONTROLS = /[\r\n\x00-\x08\x0b\x0c\x0e-\x1f]/;
// xterm wraps clipboard text once when the program enables bracketed paste.
// Inspect that envelope's payload; retain the original bytes for delivery.
function requiresPasteReview(data) {
  if (data.startsWith(OPEN) && data.endsWith(CLOSE)) return CONTROLS.test(data.slice(OPEN.length, -CLOSE.length));
  // A partial/malformed paste envelope is not an ordinary cursor/function key.
  if (data.includes(OPEN) || data.includes(CLOSE)) return true;
  return data.length > 2 && CONTROLS.test(data) && !/^\x1b\[[0-9;]*[~A-Za-z]$/.test(data);
}
// Only this app's current renderer may send input. Clipboard provenance comes
// from its DOM paste handler, before xterm normalizes or adds its envelope.
// Verify those emitted bytes against that raw text; do not infer clipboard
// origin from escape syntax (mouse/key protocols can contain the same bytes).
function inputNeedsReview(value) {
  if (value.inputType === 'terminal') {
    if (Object.prototype.hasOwnProperty.call(value, 'pasteText')) throw Error('Terminal input cannot claim clipboard text.');
    // Bulk text insertion may reach xterm without a DOM clipboard event.
    // Preserve multiline review while ordinary Enter and terminal protocols stay immediate.
    return value.data.length > 2 && /[\r\n]/.test(value.data);
  }
  if (value.inputType === 'paste') {
    if (typeof value.pasteText !== 'string' || Buffer.byteLength(value.pasteText) > 60000) throw Error('Invalid clipboard input.');
    const normalized = value.pasteText.replace(/\r?\n/g, '\r');
    if (value.data !== normalized && value.data !== OPEN + normalized + CLOSE) throw Error('Clipboard input bytes do not match the pasted text.');
    return CONTROLS.test(value.pasteText);
  }
  if (value.inputType !== undefined) throw Error('Invalid terminal input source.');
  // Older internal callers retain the conservative legacy classification.
  return requiresPasteReview(value.data);
}
// A native sheet can resolve before its parent regains key-window focus. Wait
// briefly for natural restoration, never activate a window or retain a paste
// after its exact document/selection/connection ceases to be current.
async function waitForPasteFocus({ isCurrent, isFocused, timeoutMs = 400 }) {
  const deadline = performance.now() + timeoutMs;
  do {
    if (!isCurrent()) return false;
    if (isFocused()) return true;
    await new Promise(resolve => setTimeout(resolve, 16));
  } while (performance.now() <= deadline);
  return false;
}
module.exports = { requiresPasteReview, inputNeedsReview, waitForPasteFocus };
