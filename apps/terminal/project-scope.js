'use strict';
// Local checkout identity, never a remote URL or a folder-name guess. Separate
// worktrees remain separate; subfolders and symlinks to one checkout agree.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const scopeForRoot = root => crypto.createHash('sha256').update(root).digest('hex');
async function scopeForFolder(cwd, { timeout = 2000 } = {}) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  try {
    const root = await new Promise((resolve, reject) => execFile('/usr/bin/git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', cwd, 'rev-parse', '--show-toplevel'],
      { timeout, maxBuffer: 64 * 1024, env: { PATH: '/usr/bin:/bin', GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout) => error ? reject(error) : resolve(stdout.trim()))); // privacy-flow: terminal-project-local
    return scopeForRoot(await fs.realpath(root));
  } catch { return null; }
}
module.exports = { scopeForRoot, scopeForFolder };
