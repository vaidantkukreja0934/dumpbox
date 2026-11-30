'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'backend', 'notes.js'), 'utf8');

assert.match(source, /MAX_INLINE_IMAGE_BYTES\s*=\s*4\s*\*\s*1024\s*\*\s*1024/, 'inline image size limit exists');
assert.match(source, /function inlineImages\(html,noteId,\{attachedOnly=false\}=\{\}\)/,
  'inlineImages supports private and public modes');
assert.match(source, /SELECT \* FROM files WHERE id=\? AND trashed_at IS NULL AND user_id=\?/,
  'private export only inlines images owned by the note author');
assert.match(source, /Image omitted: larger than 4 MB/, 'oversize images get an explicit placeholder');
assert.match(source, /buildExport\(\{id:r\.nid,title:r\.title,body:r\.body\},fmt,\{publicExport:true\}\)/,
  'public exports keep the attached-only boundary');

console.log('AUD-E-01 note export image static checks passed.');
