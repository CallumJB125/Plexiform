import { basicSetup } from 'codemirror';
import { EditorState, Compartment } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { json } from '@codemirror/lang-json';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';

const language = path => /\.[cm]?[jt]sx?$/.test(path) ? javascript({ typescript: /\.[cm]?tsx?$/.test(path), jsx: /x$/.test(path) })
  : /\.py$/.test(path) ? python() : /\.json$/.test(path) ? json() : /\.css$/.test(path) ? css() : /\.html?$/.test(path) ? html() : [];
export function create({ parent, onChange, onSave }) {
  let current = null, setting = false;
  const states = new Map(), readOnly = new Compartment();
  const theme = EditorView.theme({
    '&': { height: '100%', color: 'var(--text)', backgroundColor: 'var(--bg)' },
    '.cm-scroller': { fontFamily: 'var(--mono)', fontSize: '12px', lineHeight: '1.65', overflow: 'auto' },
    '.cm-content': { padding: '12px 0', caretColor: 'var(--text)' },
    '.cm-gutters': { backgroundColor: 'var(--bg)', color: 'var(--faint)', border: 'none' },
    '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--surface)' },
    '.cm-cursor': { borderLeftColor: 'var(--text)' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: 'var(--sel)' },
    '.cm-panels': { backgroundColor: 'var(--surface)', color: 'var(--text)' },
    '.cm-searchMatch': { backgroundColor: '#d2992233' },
  });
  const makeState = (text, path, locked) => EditorState.create({ doc: text, extensions: [basicSetup, theme,
    syntaxHighlighting(HighlightStyle.define([
      { tag: [tags.keyword, tags.modifier], color: 'var(--code-keyword)' },
      { tag: [tags.string, tags.regexp], color: 'var(--code-string)' },
      { tag: [tags.number, tags.bool, tags.null], color: 'var(--code-number)' },
      { tag: tags.comment, color: 'var(--code-comment)', fontStyle: 'italic' },
    ])),
    EditorState.lineSeparator.of(text.includes('\r\n') ? '\r\n' : '\n'), language(path),
    readOnly.of(EditorState.readOnly.of(locked)), keymap.of([{ key: 'Mod-s', run: () => { onSave(); return true; } }]),
    EditorView.updateListener.of(update => { if (update.docChanged && !setting) onChange(view.state.sliceDoc()); }),
  ] });
  const view = new EditorView({ parent, state: makeState('', '', true) });
  return {
    show({ key, text, path, locked = false }) {
      if (current === key && view.state.sliceDoc() === text) return;
      if (current) states.set(current, view.state);
      const old = states.get(key);
      setting = true;
      view.setState(old && old.sliceDoc() === text ? old : makeState(text, path, locked));
      current = key; setting = false;
    },
    forget(key) { states.delete(key); if (current === key) current = null; },
    focus() { view.focus(); },
  };
}
