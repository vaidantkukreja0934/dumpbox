#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { createFreshInstallMarker } = require('../backend/core/startup-storage-check');

function usage() {
  console.log(`Usage: node scripts/mark-fresh-install.js [--data-dir DIR] [--storage-dir DIR]

Creates the one-time marker that authorises first initialisation of DumpBox.
Refuses to run if a database, settings file, session secret or any user data
already exists. The marker is consumed automatically after the first successful
database migration.`);
}

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  usage();
  process.exit(0);
}

const dataDir = arg('--data-dir');
const storageDir = arg('--storage-dir');
if ((dataDir && !storageDir) || (!dataDir && storageDir)) {
  console.error('ERROR: --data-dir and --storage-dir must be supplied together.');
  process.exit(2);
}
if (dataDir && (!path.isAbsolute(dataDir) || !path.isAbsolute(storageDir))) {
  console.error('ERROR: data and storage directories must be absolute paths.');
  process.exit(2);
}

try {
  const result = createFreshInstallMarker(dataDir ? { dataDir, storageDir } : {});
  console.log(`Fresh-install marker created: ${result.markerFile}`);
  console.log(`Data: ${result.dataDir}`);
  console.log(`Storage: ${result.storageDir}`);
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
}
