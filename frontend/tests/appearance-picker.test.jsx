import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import AppearancePanel from '../src/AppearancePanel.jsx';
import { APPEARANCE_DEFAULTS as D } from '../src/appearance.js';

afterEach(cleanup);

function makePrefs() {
  return { ...D, skin: 'glass', theme: 'dark', colors: {}, acc: { glass: { dark: '#86a4ff' } }, acc2: {} };
}

const HEX_RE = /^#[0-9a-f]{6}$/i;

function openPopover(label) {
  fireEvent.click(screen.getByLabelText(label));
  return screen.getByRole('dialog');
}

describe('AppearancePanel colour pickers (popover contract, m14194)', () => {
  it('renders popover trigger buttons and hex fields; no slider UI until opened', () => {
    render(<AppearancePanel prefs={makePrefs()} setPrefs={vi.fn()} />);

    expect(screen.getByLabelText('Background picker')).toBeTruthy();
    expect(screen.getByLabelText('Background hex')).toBeTruthy();
    expect(screen.getByLabelText('Accent picker')).toBeTruthy();
    expect(screen.getByLabelText('Accent hex')).toBeTruthy();
    expect(screen.getByLabelText('Custom accent colour')).toBeTruthy();

    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Select commits the previewed swatch colour exactly once and closes', () => {
    const setPrefs = vi.fn();
    render(<AppearancePanel prefs={makePrefs()} setPrefs={setPrefs} />);

    openPopover('Background picker');
    expect(screen.getByRole('listbox', { name: 'Preset colours' })).toBeTruthy();

    const swatch = screen.getByLabelText('#ffffff');
    fireEvent.pointerDown(swatch, { pointerId: 1, clientX: 10, clientY: 10, button: 0, pointerType: 'mouse' });
    fireEvent.pointerUp(swatch, { pointerId: 1, clientX: 10, clientY: 10, button: 0, pointerType: 'mouse' });
    expect(setPrefs).not.toHaveBeenCalled(); // press+release previews only

    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    expect(setPrefs).toHaveBeenCalledTimes(1);
    const colors = setPrefs.mock.calls[0][0].colors.dark;
    expect(colors.bg).toMatch(HEX_RE);
    expect(colors.bg).not.toBe(D.colors.dark.bg);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Cancel closes without saving any previewed colour', () => {
    const setPrefs = vi.fn();
    render(<AppearancePanel prefs={makePrefs()} setPrefs={setPrefs} />);

    openPopover('Accent picker');
    const swatch = screen.getByLabelText('#000000');
    fireEvent.pointerDown(swatch, { pointerId: 2, clientX: 10, clientY: 10, button: 0, pointerType: 'mouse' });
    fireEvent.pointerUp(swatch, { pointerId: 2, clientX: 10, clientY: 10, button: 0, pointerType: 'mouse' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(setPrefs).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('hex text field still live-updates and ignores invalid values', () => {
    const setPrefs = vi.fn();
    render(<AppearancePanel prefs={makePrefs()} setPrefs={setPrefs} />);

    const hex = screen.getByLabelText('Accent hex');
    fireEvent.change(hex, { target: { value: '#aabbcc' } });
    expect(setPrefs).toHaveBeenCalledTimes(1);
    expect(setPrefs.mock.calls[0][0].acc.glass.dark).toBe('#aabbcc');

    fireEvent.change(hex, { target: { value: '#zzz' } });
    expect(setPrefs).toHaveBeenCalledTimes(1); // invalid → no write
  });

  function Harness() {
    const [p, setP] = React.useState(() => makePrefs());
    return <AppearancePanel prefs={p} setPrefs={setP} />;
  }

  it('reset enables only after a committed picker change, then clears it', () => {
    render(<Harness />);

    const reset = screen.getByLabelText('Reset Background');
    expect(reset.disabled).toBe(true);

    openPopover('Background picker');
    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    expect(screen.getByLabelText('Reset Background').disabled).toBe(false);

    fireEvent.click(screen.getByLabelText('Reset Background'));
    expect(screen.getByLabelText('Reset Background').disabled).toBe(true);
  });

  it('custom accent circle opens the popover and Select commits to accent', () => {
    const setPrefs = vi.fn();
    render(<AppearancePanel prefs={makePrefs()} setPrefs={setPrefs} />);

    openPopover('Custom accent colour');
    const swatch = screen.getAllByRole('option')[0];
    fireEvent.pointerDown(swatch, { pointerId: 3, clientX: 10, clientY: 10, button: 0, pointerType: 'mouse' });
    fireEvent.pointerUp(swatch, { pointerId: 3, clientX: 10, clientY: 10, button: 0, pointerType: 'mouse' });
    fireEvent.click(screen.getByRole('button', { name: 'Select' }));

    expect(setPrefs).toHaveBeenCalledTimes(1);
    expect(setPrefs.mock.calls[0][0].acc.glass.dark).toMatch(HEX_RE);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('custom accent trigger anchors its popover to the trigger (portal + positioning)', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON() {} });
    const setPrefs = vi.fn();
    render(<AppearancePanel prefs={makePrefs()} setPrefs={setPrefs} />);

    const trig = screen.getByLabelText('Custom accent colour');
    trig.getBoundingClientRect = () => ({ top: 200, bottom: 230, left: 340, right: 378, width: 38, height: 30, toJSON() {} });
    fireEvent.click(trig);
    const dlg = screen.getByRole('dialog');
    expect(document.body.contains(dlg)).toBe(true);
    expect(dlg.style.top).toBe('238px'); // bottom(230) + GAP(8)
  });
});
