'use strict';
// Edit only a file previously opened by the project reader. Writes use a pinned
// descriptor, so a replaced path cannot redirect them to a different file.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const MAX_BYTES = 128 * 1024;
function createProjectEdits() {
  const grants = new Map(), busy = new Set();
  function grant(root, name, bytes) {
    const revision = digest(bytes);
    for (const [token, old] of grants) if (old.root === root && old.name === name) {
      old.revision = revision; return { editToken: token, revision };
    }
    if (grants.size >= 64) return {};
    const editToken = crypto.randomBytes(24).toString('hex');
    grants.set(editToken, { root, name, revision });
    return { editToken, revision };
  }
  async function save(token, revision, content, { keep = () => true } = {}) {
    const cap = grants.get(token);
    if (!cap || typeof content !== 'string' || Buffer.byteLength(content) > MAX_BYTES || content.includes('\0')) throw Error('Reopen this text file before saving.');
    if (revision !== cap.revision) throw Error('The file changed on disk. Your draft is kept; reload the file before saving.');
    const key = cap.root + '\0' + cap.name;
    if (busy.has(key)) throw Error('This file is already saving.');
    busy.add(key);
    let handle;
    try {
      if (await fs.realpath(cap.root) !== cap.root) throw Error('The project folder changed. Reopen the project.');
      let file = cap.root;
      for (const part of cap.name.split('/')) {
        if (!part || part === '..' || part === '.git') throw Error('Reopen this project file.');
        file = path.join(file, part);
        if ((await fs.lstat(file)).isSymbolicLink()) throw Error('Symlink files cannot be edited here.');
      }
      handle = await fs.open(file, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const before = await handle.stat(), real = await fs.realpath(file), atPath = await fs.lstat(file);
      if (!before.isFile() || before.nlink !== 1 || before.size > MAX_BYTES || real !== file || atPath.ino !== before.ino || atPath.dev !== before.dev) throw Error('The file changed location. Reopen it before saving.');
      const buffer = Buffer.alloc(MAX_BYTES + 1), { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const after = await handle.stat();
      if (bytesRead > MAX_BYTES || digest(buffer.subarray(0, bytesRead)) !== revision || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw Error('The file changed on disk. Your draft is kept; reload the file before saving.');
      if (keep() !== true) throw Error('The selected session changed. Your draft is kept.');
      const latest = await fs.lstat(file);
      if (latest.isSymbolicLink() || latest.ino !== before.ino || latest.dev !== before.dev || latest.mtimeMs !== after.mtimeMs || latest.size !== after.size) throw Error('The file changed on disk. Your draft is kept; reload the file before saving.');
      if (keep() !== true) throw Error('The selected session changed. Your draft is kept.');
      const bytes = Buffer.from(content);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
        if (!bytesWritten) throw Error('The file could not be saved. Your draft is kept.');
        offset += bytesWritten;
      }
      await handle.truncate(bytes.length); await handle.sync();
      cap.revision = digest(bytes);
      return { editToken: token, revision: cap.revision };
    } finally { await handle?.close(); busy.delete(key); }
  }
  return { grant, save, release(token) { const cap = grants.get(token); if (cap && busy.has(cap.root + '\0' + cap.name)) return false; grants.delete(token); return true; } };
}
module.exports = { createProjectEdits };
