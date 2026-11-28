import { describe, expect, it } from 'vitest';
import { APPEARANCE_DEFAULTS, FONT_NAME, applyAppearance, cleanCustomFonts, customFontOf, exportTheme, fontStackFor, importTheme } from '../src/appearance.js';

const mine = [{ id: 'ab12cd34', name: 'Avenir Next', kind: 'local' }];

describe('custom fonts', () => {
  it('keeps valid fonts and drops bad ids, duplicates and CSS-injection names', () => {
    const out = cleanCustomFonts([
      { id: 'ab12cd34', name: 'Avenir Next', kind: 'local' },
      { id: 'bad id', name: 'X', kind: 'local' },
      { id: 'ab12cd34', name: 'Dup', kind: 'local' },
      { id: 'cd34ef56', name: 'Evil";}body{display:none', kind: 'file' },
      { id: 'ef56ab78', name: 'Noto Sans 日本語', kind: 'file' },
    ]);
    expect(out).toEqual([mine[0], { id: 'ef56ab78', name: 'Noto Sans 日本語', kind: 'file' }]);
    expect(cleanCustomFonts('nope')).toEqual([]);
    expect(cleanCustomFonts(Array.from({ length: 30 }, (_, i) => ({ id: 'id' + String(i).padStart(4, '0'), name: 'F' + i }))).length).toBe(12);
  });

  it('only accepts safe family names', () => {
    expect(FONT_NAME.test('Fira Code (Retina)')).toBe(true);
    expect(FONT_NAME.test('a";b')).toBe(false);
  });

  it('builds a quoted font stack for a selected custom font and ignores unknown ids', () => {
    expect(fontStackFor({ font: 'c:ab12cd34', customFonts: mine }).startsWith('"Avenir Next",')).toBe(true);
    expect(fontStackFor({ font: 'c:zzzzzzzz', customFonts: mine })).toBeNull();
    expect(customFontOf({ font: 'serif', customFonts: mine })).toBeNull();
  });

  it('applies the custom font to --font and clears it again for a preset', () => {
    applyAppearance({ ...APPEARANCE_DEFAULTS, font: 'c:ab12cd34', customFonts: mine }, 'dark', 'dark');
    expect(document.documentElement.style.getPropertyValue('--font')).toContain('"Avenir Next"');
    applyAppearance({ ...APPEARANCE_DEFAULTS, font: 'default', customFonts: mine }, 'dark', 'dark');
    expect(document.documentElement.style.getPropertyValue('--font')).toBe('');
  });

  it('shares font names in theme codes but never uploaded files, and rejects hostile codes', () => {
    const imported = importTheme(exportTheme({ ...APPEARANCE_DEFAULTS, font: 'c:ab12cd34', customFonts: mine, theme: 'dark' }));
    expect(imported.font).toBe('c:ab12cd34');
    expect(imported.customFonts).toEqual(mine);
    const uploaded = importTheme(exportTheme({ ...APPEARANCE_DEFAULTS, font: 'c:ef56ab78', customFonts: [{ id: 'ef56ab78', name: 'Mine', kind: 'file' }], theme: 'dark' }));
    expect(uploaded.customFonts[0].kind).toBe('local');
    const hostile = btoa(unescape(encodeURIComponent(JSON.stringify({ skin: 'glass', theme: 'dark', font: 'c:ab12cd34', customFonts: [{ id: 'ab12cd34', name: 'x";}*{x:y', kind: 'local' }] }))));
    expect(importTheme('DBX2:' + hostile).font).toBeUndefined();
  });
});
