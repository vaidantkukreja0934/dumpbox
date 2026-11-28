'use strict';

const path = require('node:path');

function invalid(message) {
  throw Object.assign(new Error(message), { code: 'INVALID_SERVER_CONFIG' });
}

function parseLocalImportMaxGb(value = process.env.DUMPBOX_LOCAL_IMPORT_MAX_GB) {
  const raw = value === undefined || value === '' ? '5' : String(value).trim();
  if (!/^(?:[1-9]\d{0,2})(?:\.\d{1,2})?$/.test(raw)) invalid('DUMPBOX_LOCAL_IMPORT_MAX_GB must be between 1 and 1024 GB');
  const maxGb = Number(raw);
  if (!Number.isFinite(maxGb) || maxGb < 1 || maxGb > 1024) invalid('DUMPBOX_LOCAL_IMPORT_MAX_GB must be between 1 and 1024 GB');
  return maxGb;
}

function parseLocalRootSpecs(value = process.env.DUMPBOX_LOCAL_ROOTS || '') {
  const raw = String(value);
  if (!raw.trim()) return [];
  const specs = [];
  const names = new Set();
  for (const entry of raw.split(';')) {
    const definition = entry.trim();
    const separator = definition.indexOf('=');
    const barePath = separator < 0 && path.isAbsolute(definition);
    if (separator < 1 && !barePath) invalid('DUMPBOX_LOCAL_ROOTS entries must use Name=/absolute/path');
    const dir = barePath ? definition : definition.slice(separator + 1).trim();
    const name = barePath ? (path.basename(dir) || dir) : definition.slice(0, separator).trim();
    if (!/^[A-Za-z0-9 _.-]{1,80}$/.test(name) || !path.isAbsolute(dir) || dir.length > 4096 || dir.includes('\0')) {
      invalid('DUMPBOX_LOCAL_ROOTS contains an invalid name or absolute path');
    }
    const normalized = name.toLocaleLowerCase();
    if (names.has(normalized)) invalid('DUMPBOX_LOCAL_ROOTS contains duplicate root names');
    names.add(normalized);
    specs.push({ name, dir: path.resolve(dir) });
  }
  return specs;
}

module.exports = { parseLocalImportMaxGb, parseLocalRootSpecs };
