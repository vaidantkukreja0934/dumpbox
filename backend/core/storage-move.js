'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { createStorageEngine } = require('./storage-engine');

async function inspectStorageTree(source) {
  const rootInfo = await fsp.lstat(source);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw Object.assign(new Error('The current storage folder is not a safe directory.'), { status: 400 });
  }
  let bytes = 0;
  const visit = async directory => {
    const entries = await fsp.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      const info = await fsp.lstat(full);
      if (info.isSymbolicLink()) throw Object.assign(new Error('The current storage folder contains a symbolic link and cannot be moved safely.'), { status: 400 });
      if (info.isDirectory()) await visit(full);
      else if (info.isFile()) bytes += info.size;
      else throw Object.assign(new Error('The current storage folder contains an unsupported file type.'), { status: 400 });
    }
  };
  await visit(source);
  return bytes;
}

async function copyStorageTree(source, destination, job, total, { onDestinationCreated = null, onProgress = null } = {}) {
  await fsp.mkdir(destination, { recursive: false, mode: 0o700 });
  if (onDestinationCreated) onDestinationCreated(await fsp.lstat(destination));
  const sourceFiles = createStorageEngine({ activeRoot: source });
  const destinationFiles = createStorageEngine({ activeRoot: destination });
  const visit = async (from, to) => {
    const entries = await fsp.readdir(from, { withFileTypes: true });
    for (const entry of entries) {
      const sourcePath = path.join(from, entry.name);
      const targetPath = path.join(to, entry.name);
      const info = await fsp.lstat(sourcePath);
      if (info.isSymbolicLink()) throw Object.assign(new Error('Storage changed during the move. No symbolic links were copied.'), { status: 409 });
      if (info.isDirectory()) {
        const relative = path.relative(destination, targetPath).split(path.sep).join('/');
        destinationFiles.ensureDirectory(relative, { area: 'active' });
        await visit(sourcePath, targetPath);
      } else if (info.isFile()) {
        const relative = path.relative(source, sourcePath).split(path.sep).join('/');
        const sourceStream = sourceFiles.createReadStream(relative, { area: 'active' });
        const opened = sourceStream.dumpboxStat;
        const sameVersion = (left, right) => left.dev === right.dev && left.ino === right.ino &&
          left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
        if (!sameVersion(info, opened)) {
          sourceStream.destroy();
          throw Object.assign(new Error('Storage changed during the move. A file changed before it was copied.'), { status: 409 });
        }
        const openedSize = opened.size;
        await destinationFiles.writeStream(relative, sourceStream, { area: 'active' });
        let after;
        try { after = await fsp.lstat(sourcePath); }
        catch { throw Object.assign(new Error('Storage changed during the move. A source file disappeared.'), { status: 409 }); }
        if (!sameVersion(opened, after)) throw Object.assign(new Error('Storage changed during the move. A file changed while it was copied.'), { status: 409 });
        job.copiedBytes += openedSize;
        job.progress = total ? Math.min(99, Math.floor(job.copiedBytes / total * 100)) : 99;
        if (onProgress) onProgress(job);
      } else {
        throw Object.assign(new Error('Storage changed during the move. Unsupported files were not copied.'), { status: 409 });
      }
    }
  };
  await visit(source, destination);
  if (job.copiedBytes !== total) throw Object.assign(new Error('Storage changed during the move. The copied size no longer matches the source scan.'), { status: 409 });
}

module.exports = { inspectStorageTree, copyStorageTree };
