'use strict';
// Editor drafts belong to this window; the same agent terminal stays mounted.
window.createProjectView = ({ api, onChange = () => {} }) => {
  const $ = id => document.getElementById(id), documents = new Map(), selections = new Map();
  let sessionId = null, project = null, file = null, fileId = null, mode = 'file', serial = 0, visible = false, loading = false, attempted = false, searchTimer, confirmAction;
  const safe = value => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '');
  const check = result => { if (result?.error) throw Error(result.error); return result; };
  const dirty = doc => typeof doc?.draft === 'string' && doc.draft !== doc.content;
  const keyOf = id => sessionId + ':' + id;
  const reportDrafts = () => { void api.drafts?.({ count: [...documents.values()].filter(dirty).length }); };
  const editor = window.PlexiformEditor.create({ parent: $('project-editor'), onChange: text => {
    if (!file) return; file.draft = text; file.error = ''; paintStatus(); tabs(); reportDrafts();
  }, onSave: () => { void save(); } });
  function paintStatus() {
    $('editor-save').disabled = !file?.editToken || !dirty(file) || file.saving;
    $('editor-save').textContent = file?.saving ? 'Saving…' : 'Save ⌘S';
    $('editor-reload').disabled = !file || file.saving;
    $('editor-status').textContent = file?.error || (file?.saving ? 'Saving file…' : dirty(file) ? 'Unsaved changes' : file?.saved ? 'Saved' : file?.editToken ? 'Edit code · ⌘S to save' : '');
  }
  function tabs() {
    const fragment = document.createDocumentFragment();
    for (const doc of documents.values()) {
      if (doc.sessionId !== sessionId || doc.scope !== project?.scope) continue;
      const button = document.createElement('button'); button.type = 'button'; button.setAttribute('role', 'tab');
      button.setAttribute('aria-selected', String(file === doc)); button.textContent = doc.path.split('/').pop() + (dirty(doc) ? ' •' : ''); button.title = doc.path;
      button.addEventListener('click', () => { file = doc; fileId = doc.id; preview(); files(); });
      const group = document.createElement('div'); group.className = 'editor-tab';
      const close = document.createElement('button'); close.type = 'button'; close.textContent = '×'; close.setAttribute('aria-label', 'Close ' + doc.path);
      close.disabled = doc.saving;
      close.addEventListener('click', () => {
        if (doc.saving) return;
        const remove = () => { if (doc.editToken) void api.project({ action: 'release', sessionId: doc.sessionId, editToken: doc.editToken }); documents.delete(doc.key); editor.forget(doc.key); if (file === doc) { file = [...documents.values()].filter(d => d.sessionId === sessionId && d.scope === project?.scope).at(-1) || null; fileId = file?.id || null; } preview(); files(); reportDrafts(); };
        if (dirty(doc)) ask('Closing this file discards its unsaved draft.', 'Discard draft', remove); else remove();
      });
      group.append(button, close); fragment.append(group);
    }
    $('editor-tabs').replaceChildren(fragment);
  }
  function ask(message, label, action) {
    confirmAction = action; $('editor-confirm').querySelector('span').textContent = message;
    $('editor-confirm-reload').textContent = label; $('editor-confirm').hidden = false;
  }
  function preview() {
    $('editor-confirm').hidden = true;
    $('project-source').setAttribute('aria-pressed', String(mode === 'file'));
    $('project-diff').setAttribute('aria-pressed', String(mode === 'diff'));
    $('project-file-name').textContent = file?.path || 'Select a file';
    const code = mode === 'file' && typeof file?.draft === 'string';
    $('project-editor').hidden = !code;
    if (code) editor.show({ key: file.key, text: file.draft, path: file.path, locked: !file.editToken });
    $('project-code').hidden = mode !== 'diff' || typeof file?.diff !== 'string' || !file.diff;
    $('project-code').textContent = mode === 'diff' ? safe(file?.diff || '') : '';
    $('project-message').textContent = file ? (mode === 'diff' ? (dirty(file) ? 'Changes below are from disk; your editor draft is unsaved.' : file.diffNotice) : file.fileNotice) || '' : project ? 'Open a file to start editing. Your agent stays alongside it.' : 'Open a Git project to start editing alongside your agent.';
    $('project-message').hidden = !$('project-message').textContent;
    paintStatus(); tabs();
  }
  function files() {
    const filter = $('project-search').value.toLowerCase(), fragment = document.createDocumentFragment();
    for (const entry of project?.files || []) {
      if (!entry.path.toLowerCase().includes(filter)) continue;
      const button = document.createElement('button'); button.className = 'project-file'; button.type = 'button';
      button.setAttribute('aria-pressed', String(entry.id === fileId)); button.title = entry.path;
      const state = document.createElement('span'); state.className = 'file-state mono'; state.textContent = entry.state || '·';
      const name = document.createElement('span'); name.textContent = entry.path;
      button.append(state, name); button.addEventListener('click', () => { void openFile(entry.id); }); fragment.append(button);
    }
    if (!fragment.childNodes.length) { const p = document.createElement('p'); p.className = 'project-message'; p.textContent = project ? 'No matching files.' : 'No project selected.'; fragment.append(p); }
    $('project-files').replaceChildren(fragment);
  }
  async function openFile(id, { reload = false } = {}) {
    if (!project || !sessionId || file?.saving) return;
    const key = keyOf(id), cached = documents.get(key); fileId = id;
    if (cached && !reload) { file = cached; preview(); files(); return; }
    if (!cached && documents.size >= 32) { $('editor-status').textContent = 'Close a file before opening another.'; return; }
    const request = ++serial, target = sessionId, token = project.token, scope = project.scope, startingDraft = cached?.draft;
    $('project-file-name').textContent = 'Opening…';
    try {
      const result = check(await api.project({ action: 'file', sessionId: target, token, fileId: id }));
      if (request !== serial || target !== sessionId) return;
      if (cached && cached.draft !== startingDraft) { cached.error = 'Reload paused because you kept editing. Your draft is kept.'; if (file === cached) { preview(); paintStatus(); } return; }
      file = { ...result.file, key, sessionId: target, scope, draft: result.file.content, error: '', saved: cached?.saved && cached.revision === result.file.revision };
      documents.set(key, file); preview(); files(); reportDrafts();
    } catch (error) { if (request === serial) $('editor-status').textContent = safe(error.message); }
  }
  async function save() {
    const doc = file, target = sessionId;
    if (!doc?.editToken || !dirty(doc) || doc.saving) return;
    const content = doc.draft; doc.saving = true; doc.error = ''; paintStatus(); tabs();
    try {
      const result = check(await api.project({ action: 'save', sessionId: target, editToken: doc.editToken, revision: doc.revision, content }));
      doc.content = content; doc.revision = result.saved.revision; doc.saved = true;
    } catch (error) { doc.error = safe(error.message); }
    finally { doc.saving = false; reportDrafts(); if (file === doc) { paintStatus(); tabs(); if (!doc.error && !dirty(doc) && target === sessionId) void load(); } }
  }
  async function load(action = 'snapshot') {
    if (!sessionId || loading || file?.saving || typeof api.project !== 'function') return;
    attempted = true;
    const request = ++serial, target = sessionId, previous = project, query = $('project-search').value; loading = true;
    $('project-refresh').disabled = true; $('project-open').disabled = true;
    try {
      const result = check(await api.project({ action, sessionId: target, query }));
      if (request !== serial || target !== sessionId || query !== $('project-search').value || result.cancelled) return;
      project = result.project;
      if (!project || !Array.isArray(project.files)) throw Error('Project information is unavailable.');
      $('project-name').textContent = project.name;
      const matches = project.matchingFiles ?? project.files.length;
      $('project-summary').textContent = `${project.branch} · ${project.changed} changed · ${project.totalFiles} files${query ? ` · ${matches} ${matches === 1 ? 'match' : 'matches'}` : ''}${project.limited ? ' · first 800 shown; search all files' : ''}`;
      $('project-footer').textContent = `${project.folder} · refreshed ${new Date(project.capturedAt).toLocaleTimeString()}`;
      if (previous && previous.scope !== project.scope) { fileId = null; file = null; }
      if (file && !dirty(file) && project.files.some(f => f.id === fileId)) void openFile(fileId, { reload: true });
      files(); preview();
    } catch (error) {
      if (request === serial) {
        project = null; files(); preview();
        $('project-summary').textContent = safe(error.message); $('project-footer').textContent = 'Project unavailable · editor drafts kept';
      }
    } finally {
      loading = false; $('project-refresh').disabled = false; $('project-open').disabled = false; onChange();
      if (visible && (!attempted || query !== $('project-search').value)) void load();
    }
  }
  $('project-open').addEventListener('click', () => { void load('open'); });
  $('project-refresh').addEventListener('click', () => { void load(); });
  $('editor-save').addEventListener('click', () => { void save(); });
  $('editor-reload').addEventListener('click', () => { if (dirty(file)) ask('Reloading discards this unsaved draft.', 'Reload file', () => { void openFile(fileId, { reload: true }); }); else void openFile(fileId, { reload: true }); });
  $('editor-confirm-reload').addEventListener('click', () => { $('editor-confirm').hidden = true; confirmAction?.(); });
  $('editor-keep').addEventListener('click', () => { $('editor-confirm').hidden = true; editor.focus(); });
  $('project-search').addEventListener('input', () => { ++serial; files(); clearTimeout(searchTimer); searchTimer = setTimeout(() => { void load(); }, 180); });
  for (const name of ['source', 'diff']) $('project-' + name).addEventListener('click', () => { mode = name === 'source' ? 'file' : 'diff'; preview(); });
  setInterval(() => { if (visible && document.hasFocus() && !document.hidden) void load(); }, 15000);
  return {
    scope(id) { return id === sessionId ? project?.scope ?? null : null; },
    show(id, on) {
      visible = on;
      if (id !== sessionId) {
        if (sessionId) selections.set(sessionId, file?.key);
        ++serial; clearTimeout(searchTimer); sessionId = id; project = null; file = documents.get(selections.get(id)) || null; fileId = file?.id || null; attempted = false;
        $('project-search').value = ''; $('project-name').textContent = 'Project'; files(); preview();
      }
      if (visible && !attempted && !loading) void load();
    },
  };
};
