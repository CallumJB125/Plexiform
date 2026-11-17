'use strict';
// A local project browser/editor. Main chooses the folder from the selected
// keeper session or a native folder picker. The renderer gets opaque file IDs,
// never a general filesystem or command interface.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { scopeForRoot } = require('./project-scope');
const { createProjectEdits } = require('./project-edit');
const MAX_FILES = 800, MAX_BYTES = 128 * 1024, TTL = 5 * 60 * 1000;
const label = value => String(value).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 600);
const within = (root, file) => file === root || file.startsWith(root + path.sep);
const safeRelative = file => typeof file === 'string' && file && !path.isAbsolute(file) && !file.includes('\0') && !file.split(/[\\/]/).some(p => p === '..' || p === '.git');
function git(cwd, args) {
  return new Promise((resolve, reject) => execFile('/usr/bin/git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-C', cwd, ...args], {
    timeout: 3000, maxBuffer: 4 * 1024 * 1024,
    env: { PATH: '/usr/bin:/bin', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', LC_ALL: 'C' },
  }, (error, stdout) => error ? reject(Error('Project information is unavailable. Refresh or choose a local Git project.')) : resolve(stdout))); // privacy-flow: terminal-project-local
}
function changesOf(output) {
  const out = new Map(), parts = output.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]; if (!p) continue;
    out.set(p.slice(3), p.slice(0, 2).trim());
    if (p[0] === 'R' || p[0] === 'C') i++;
  }
  return out;
}
function createProjectReader({ now = Date.now } = {}) {
  const capabilities = new Map();
  const edits = createProjectEdits();
  async function snapshot(cwd, { query = '' } = {}) {
    if (typeof query !== 'string' || query.length > 200) throw Error('Use a file search of 200 characters or fewer.');
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw Error('Choose a local project folder.');
    const root = await fs.realpath((await git(cwd, ['rev-parse', '--show-toplevel'])).trim());
    if (root === path.parse(root).root || root === await fs.realpath(os.homedir())) throw Error('Choose a specific project checkout.');
    const [listed, status, branch] = await Promise.all([
      git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']),
      git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']),
      git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => 'Detached HEAD'),
    ]);
    const changes = changesOf(status);
    // Include tracked deletions so their staged/working diff remains reviewable.
    const names = [...new Set([...listed.split('\0'), ...changes.keys()])].filter(safeRelative).filter(n => !n.endsWith('/')).sort();
    const matches = names.filter(name => name.toLowerCase().includes(query.toLowerCase()));
    // Keep changed files easy to reach without hiding the rest from search.
    matches.sort((a, b) => Number(changes.has(b)) - Number(changes.has(a)) || a.localeCompare(b));
    const token = crypto.randomBytes(20).toString('hex'), files = new Map();
    for (const name of matches.slice(0, MAX_FILES)) {
      const id = crypto.createHash('sha256').update(root + '\0' + name).digest('hex').slice(0, 24);
      files.set(id, name);
    }
    for (const [key, cap] of capabilities) if (now() - cap.at > TTL) capabilities.delete(key);
    while (capabilities.size >= 8) capabilities.delete(capabilities.keys().next().value);
    capabilities.set(token, { root, files, at: now() });
    return { token, scope: scopeForRoot(root), name: label(path.basename(root)), folder: label(root), branch: label(branch.trim()), changed: changes.size,
      totalFiles: names.length, matchingFiles: matches.length, query, limited: matches.length > MAX_FILES, capturedAt: now(),
      files: [...files].map(([id, name]) => ({ id, path: label(name), state: changes.get(name) || ([...changes.keys()].some(p => p.endsWith('/') && name.startsWith(p)) ? '??' : '') })) };
  }
  async function read(token, id) {
    const cap = capabilities.get(token), name = cap?.files.get(id);
    if (!cap || !name || now() - cap.at > TTL) throw Error('Refresh the project before opening this file.');
    const root = await fs.realpath(cap.root);
    if (root !== cap.root) throw Error('The project folder changed. Refresh the project.');
    const file = path.join(root, name);
    if (!within(root, file)) throw Error('That file is outside this project.');
    let content = null, fileNotice = null, editable = {};
    try {
      let current = root;
      for (const part of name.split('/')) {
        current = path.join(current, part);
        const st = await fs.lstat(current);
        if (st.isSymbolicLink()) throw Error('Symlink targets are not opened in this view.');
      }
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = await handle.stat();
        if (!before.isFile()) throw Error('Only regular project files can be opened.');
        if (before.size > MAX_BYTES) throw Error('This file is larger than the 128 KB preview limit.');
        const bytes = Buffer.alloc(MAX_BYTES + 1), { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        const actual = await fs.lstat(file), real = await fs.realpath(file), after = await handle.stat();
        if (actual.isSymbolicLink() || !within(root, real) || actual.ino !== before.ino || actual.dev !== before.dev || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw Error('This file changed while opening. Refresh it.');
        if (bytesRead > MAX_BYTES) throw Error('This file is larger than the 128 KB preview limit.');
        if (bytes.subarray(0, bytesRead).includes(0)) throw Error('Binary file: text preview is unavailable.');
        content = bytes.subarray(0, bytesRead).toString('utf8');
        if (!Buffer.from(content).equals(bytes.subarray(0, bytesRead))) throw Error('This file is not UTF-8 text.');
        if (before.nlink === 1) editable = edits.grant(root, name, bytes.subarray(0, bytesRead));
      } finally { await handle.close(); }
    } catch (e) {
      if (e.code !== 'ENOENT') return { id, path: label(name), content: null, fileNotice: e.message, diff: null, diffNotice: 'No preview was opened.', capturedAt: now() };
      fileNotice = 'This file was deleted; its changes may still be available.';
    }
    // Disable external diff drivers/text conversion: inspecting code never runs
    // repository-provided tools. Pathspec magic is disabled for all Git calls.
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
    const [unstaged, staged] = await Promise.all([git(root, [...args, '--', name]), git(root, [...args, '--cached', '--', name])]);
    const diff = [staged ? 'STAGED CHANGES\n' + staged : '', unstaged ? 'WORKING CHANGES\n' + unstaged : ''].filter(Boolean).join('\n');
    return { id, path: label(name), content, fileNotice, ...editable, diff: diff.length <= MAX_BYTES ? diff : null,
      diffNotice: diff.length > MAX_BYTES ? 'This diff is larger than the 128 KB preview limit.' : !diff ? 'No tracked diff. Untracked files appear in the file preview.' : null, capturedAt: now() };
  }
  return { snapshot, read, save: edits.save, release: edits.release };
}
module.exports = { createProjectReader, changesOf, MAX_FILES, MAX_BYTES };
