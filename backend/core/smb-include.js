'use strict';

/**
 * Keep DumpBox's fragment in Samba's global parsing context.
 * Samba parses includes inline and later parameters win, so an include placed
 * before the main [global] section is silently overridden by it (map to guest,
 * server string, ...), while an include appended after a named share attaches
 * the fragment to that share. Appending a fresh [global] block at the end of
 * the file satisfies both rules: nothing follows it that could override the
 * fragment, and the block boundary keeps it out of the preceding share.
 */
function placeGlobalInclude(mainText, fragmentPath, stripOnly = false) {
  const target = String(fragmentPath || '').trim();
  if (!target || /[\r\n\0]/.test(target)) throw new TypeError('Invalid Samba fragment path');
  const source = String(mainText || '').replace(/^\uFEFF/, '');
  const lines = source.split(/\r?\n/);
  const kept = lines.filter(line => {
    const match = line.match(/^\s*include\s*=\s*(.*?)\s*(?:[#;].*)?$/i);
    if (/^\s*# DumpBox SMB include \(global context\)\s*$/i.test(line)) return false;
    if (/^\s*# DumpBox SMB enable(?:\s|$)/i.test(line)) return false;
    return !(match && match[1].trim() === target);
  });
  const body = kept.slice();
  while (body.length && !body[body.length - 1].trim()) body.pop();
  // Drop the [global] header this function appended last time (it is empty
  // once the include lines are removed) so repeated runs stay idempotent.
  if (body.length && /^\s*\[global\]\s*$/i.test(body[body.length - 1])) body.pop();
  while (body.length && !body[body.length - 1].trim()) body.pop();
  const text = body.join('\n');
  if (stripOnly) return text ? `${text}\n` : '';
  const block = `# DumpBox SMB include (global context)\n[global]\ninclude = ${target}`;
  return text ? `${text}\n${block}\n` : `${block}\n`;
}

module.exports = { placeGlobalInclude };
