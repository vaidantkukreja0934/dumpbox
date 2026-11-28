'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOM_CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;

function createRoomStorageRecovery({ db, roomsRoot, storage }) {
  if (!db || !path.isAbsolute(roomsRoot) || !storage) throw new TypeError('Room storage recovery dependencies are required');

  function rootEntries() {
    const root = fs.lstatSync(roomsRoot);
    if (root.isSymbolicLink() || !root.isDirectory()) throw new Error('Drop Room storage root is unsafe');
    return fs.readdirSync(roomsRoot, { withFileTypes: true });
  }

  function recoverStagedRoomDirectories() {
    for (const entry of rootEntries()) {
      const match = /^\.dumpbox-room-pending-([A-HJ-NP-Z2-9]{6})-([a-f0-9]{24})$/.exec(entry.name);
      if (!match || !entry.isDirectory() || entry.isSymbolicLink()) continue;
      const staged = path.join(roomsRoot, entry.name);
      const code = match[1];
      try {
        const room = db.prepare('SELECT id FROM drop_rooms WHERE code=?').get(code);
        const destination = storage.resolve(code, { area: 'rooms', allowMissing: true, allowRoot: false });
        if (room) {
          try { fs.lstatSync(destination); console.error('Drop Room recovery conflict; staged directory left untouched'); continue; }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          fs.renameSync(staged, destination);
        } else {
          fs.rmSync(staged, { recursive: true, force: true });
        }
        storage.syncDirectory('', { area: 'rooms' });
      } catch (error) {
        console.error('Drop Room directory recovery failed; staged data left untouched:', error.message);
      }
    }
  }

  function recoverStagedRoomFiles() {
    for (const roomEntry of rootEntries()) {
      if (!ROOM_CODE_RE.test(roomEntry.name) || !roomEntry.isDirectory() || roomEntry.isSymbolicLink()) continue;
      const room = db.prepare('SELECT id,code FROM drop_rooms WHERE code=?').get(roomEntry.name);
      const directory = path.join(roomsRoot, roomEntry.name);
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const match = /^\.dumpbox-file-pending-(\d+)-([a-f0-9]{24})$/.exec(entry.name);
        if (!match || !entry.isFile() || entry.isSymbolicLink()) continue;
        const pending = path.join(directory, entry.name);
        try {
          const file = room && db.prepare('SELECT id,stored_name FROM drop_room_files WHERE id=? AND room_id=?').get(Number(match[1]), room.id);
          if (file) {
            const destination = storage.resolve(`${room.code}/${file.stored_name}`, { area: 'rooms', allowMissing: true, allowRoot: false });
            try { fs.lstatSync(destination); console.error('Drop Room file recovery conflict; staged file left untouched:', room.code); continue; }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
            fs.renameSync(pending, destination);
          } else {
            fs.unlinkSync(pending);
          }
          storage.syncDirectory(roomEntry.name, { area: 'rooms' });
        } catch (error) {
          console.error('Drop Room file recovery failed; staged file left untouched:', roomEntry.name, error.message);
        }
      }
    }
  }

  return Object.freeze({ recoverStagedRoomDirectories, recoverStagedRoomFiles,
    recoverAll() { recoverStagedRoomDirectories(); recoverStagedRoomFiles(); } });
}

module.exports = { createRoomStorageRecovery };
