'use strict';
// This view never owns a terminal connection: switching views retains xterm,
// drafts, the keeper channel, selected session and agent tree.
window.createProjectView = ({ api, onChange = () => {} }) => {
  const $ = id => document.getElementById(id);
  let sessionId = null, project = null, file = null, fileId = null, mode = 'file', serial = 0, visible = false, loading = false, attempted = false;
  let searchTimer = null;
  const safe = value => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '');
  const check = result => { if (result?.error) throw Error(result.error); return result; };
  function preview() {
    $('project-source').setAttribute('aria-pressed', String(mode === 'file'));
    $('project-diff').setAttribute('aria-pressed', String(mode === 'diff'));
    $('project-file-name').textContent = file?.path || 'Select a file';
    const content = mode === 'diff' ? file?.diff : file?.content;
    $('project-code').hidden = typeof content !== 'string' || !content;
    $('project-code').textContent = typeof content === 'string' ? safe(content) : '';
    $('project-code').setAttribute('aria-label', mode === 'diff' ? 'Read-only file changes' : 'Read-only project file');
    $('project-message').textContent = file ? (mode === 'diff' ? file.diffNotice : file.fileNotice) || (content === '' ? 'Empty file.' : '') : project ? 'Select a file to inspect its contents or changes.' : 'Choose a local Git project, or start an agent in a project folder.';
    $('project-message').hidden = !$('project-message').textContent;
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
  async function openFile(id) {
    if (!project || !sessionId) return;
    const request = ++serial, target = sessionId, token = project.token; fileId = id; file = null; files();
    $('project-file-name').textContent = 'Opening…';
    try {
      const result = check(await api.project({ action: 'file', sessionId: target, token, fileId: id }));
      if (request !== serial || target !== sessionId) return;
      file = result.file; preview(); $('project-code').scrollTop = 0;
    } catch (error) { if (request === serial) { file = null; preview(); $('project-message').textContent = safe(error.message); $('project-message').hidden = false; } }
  }
  async function load(action = 'snapshot') {
    if (!sessionId || loading || typeof api.project !== 'function') return;
    attempted = true;
    const request = ++serial, target = sessionId, previous = project, query = $('project-search').value; loading = true;
    $('project-refresh').disabled = true; $('project-open').disabled = true;
    try {
      const result = check(await api.project({ action, sessionId: target, query }));
      if (request !== serial || target !== sessionId || query !== $('project-search').value || result.cancelled) return;
      project = result.project;
      if (!project || !Array.isArray(project.files)) throw Error('Project information is unavailable.');
      $('project-name').textContent = project.name;
      $('project-summary').textContent = `${project.branch} · ${project.changed} changed · ${project.totalFiles} files${query ? ` · ${project.matchingFiles ?? project.files.length} matches` : ''}${project.limited ? ' · first 800 shown; search all files' : ''}`;
      $('project-footer').textContent = `${project.folder} · read-only · refreshed ${new Date(project.capturedAt).toLocaleTimeString()}`;
      if (previous?.folder !== project.folder) { fileId = null; file = null; }
      files(); preview();
      if (fileId && project.files.some(f => f.id === fileId)) void openFile(fileId);
      else if (fileId) { fileId = null; file = null; preview(); }
    } catch (error) {
      if (request === serial) {
        // A refresh failure never leaves old file content labelled as current.
        project = null; file = null; fileId = null; files(); preview();
        $('project-summary').textContent = safe(error.message); $('project-footer').textContent = 'Project unavailable · local files were not changed';
      }
    } finally {
      loading = false; $('project-refresh').disabled = false; $('project-open').disabled = false; onChange();
      // A query or session can change while a bounded Git read is in flight.
      if (visible && (!attempted || query !== $('project-search').value)) void load();
    }
  }
  $('project-open').addEventListener('click', () => { void load('open'); });
  $('project-refresh').addEventListener('click', () => { void load(); });
  $('project-search').addEventListener('input', () => {
    ++serial; files(); clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { void load(); }, 180);
  });
  for (const name of ['source', 'diff']) $('project-' + name).addEventListener('click', () => { mode = name === 'source' ? 'file' : 'diff'; preview(); });
  setInterval(() => { if (visible && document.hasFocus() && !document.hidden) void load(); }, 15000);
  return {
    scope(id) { return id === sessionId ? project?.scope ?? null : null; },
    show(id, on) {
      visible = on;
      if (id !== sessionId) { ++serial; clearTimeout(searchTimer); sessionId = id; project = null; file = null; fileId = null; attempted = false; $('project-search').value = ''; $('project-name').textContent = 'Project'; files(); preview(); }
      if (visible && !attempted && !loading) void load();
    },
  };
};
