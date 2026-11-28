const path = require('path');
const fs = require('fs');

const serverSettings = require('./server-settings');
const ROOT = serverSettings.ROOT;
const DATA = serverSettings.DATA;
const STORAGE = serverSettings.getStoragePath();

const ACTIVE = path.join(STORAGE, 'active');
const TRASH = path.join(STORAGE, 'trash');
const ROOMS = path.join(STORAGE, 'rooms');

fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(ACTIVE, { recursive: true });
fs.mkdirSync(TRASH, { recursive: true });
fs.mkdirSync(ROOMS, { recursive: true });

module.exports = {
  ROOT,
  DATA,
  ACTIVE,
  TRASH,
  ROOMS
};
