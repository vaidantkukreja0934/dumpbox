'use strict';

const fs = require('node:fs');
const path = require('node:path');

function syncFile(filePath, fileSystem = fs) {
  let fd;
  try {
    fd = fileSystem.openSync(filePath, fileSystem.constants.O_RDWR | (fileSystem.constants.O_NOFOLLOW || 0));
    const info = fileSystem.fstatSync(fd);
    if (!info.isFile()) throw new Error('Expected a regular file before syncing');
    fileSystem.fsyncSync(fd);
  } finally {
    if (fd !== undefined) fileSystem.closeSync(fd);
  }
}

function syncDirectory(directory, fileSystem = fs) {
  let fd;
  try {
    fd = fileSystem.openSync(directory, fileSystem.constants.O_RDONLY);
    if (!fileSystem.fstatSync(fd).isDirectory()) throw new Error('Expected a directory before syncing');
    fileSystem.fsyncSync(fd);
  } finally {
    if (fd !== undefined) fileSystem.closeSync(fd);
  }
}

function durableRename(from, to, fileSystem = fs) {
  fileSystem.renameSync(from, to);
  syncDirectory(path.dirname(from), fileSystem);
  if (path.dirname(from) !== path.dirname(to)) syncDirectory(path.dirname(to), fileSystem);
}

function durableUnlink(filePath, fileSystem = fs) {
  fileSystem.unlinkSync(filePath);
  syncDirectory(path.dirname(filePath), fileSystem);
}

async function syncTree(root) {
  const absoluteRoot = path.resolve(root);
  const visit = async directory => {
    const info = await fs.promises.lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Restore staging contains an unsafe directory');
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const child = path.join(directory, entry.name);
      const childInfo = await fs.promises.lstat(child);
      if (childInfo.isSymbolicLink()) throw new Error('Restore staging contains a symbolic link');
      if (childInfo.isDirectory()) await visit(child);
      else if (childInfo.isFile()) {
        const handle = await fs.promises.open(child, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
        try {
          if (!(await handle.stat()).isFile()) throw new Error('Restore staging contains an unsafe file');
          await handle.sync();
        } finally { await handle.close(); }
      } else throw new Error('Restore staging contains an unsupported file type');
    }
    const handle = await fs.promises.open(directory, fs.constants.O_RDONLY);
    try {
      if (!(await handle.stat()).isDirectory()) throw new Error('Restore staging contains an unsafe directory');
      await handle.sync();
    } finally { await handle.close(); }
  };
  await visit(absoluteRoot);
}

module.exports = { syncFile, syncDirectory, durableRename, durableUnlink, syncTree };
