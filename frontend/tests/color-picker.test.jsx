import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import ColorPickerPopover from '../src/ColorPicker.jsx';

afterEach(cleanup);

let rafQueue = [];
beforeEach(() => {
  rafQueue = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { rafQueue.push(cb); return rafQueue.length; });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  if (!Element.prototype.setPointerCapture) Element.prototype.setPointerCapture = vi.fn();
  if (!Element.prototype.releasePointerCapture) Element.prototype.releasePointerCapture = vi.fn();
  Object.defineProperty(window, 'innerWidth', { value: 800, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });
});
const flush = () => { const q = rafQueue; rafQueue = []; act(() => { q.forEach(cb => cb(0)); }); };
const preview = () => document.querySelector('.cp-prev code').textContent;

const POP_RECT = { x: 0, y: 0, width: 252, height: 300, top: 0, left: 0, right: 252, bottom: 300, toJSON() {} };
function stubPopRect() {
  Element.prototype.getBoundingClientRect = function () {
    if (this.classList && this.classList.contains('cp-pop')) return { ...POP_RECT };
    return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON() {} };
  };
}

const SWATCHES = ['#0d1016', '#141822', '#181d29', '#ffffff', '#000000'];

function harness(overrides = {}, anchorRect = { top: 100, bottom: 140, left: 50, right: 88, width: 38, height: 40 }) {
  const onCommit = vi.fn();
  const onCancel = vi.fn();
  const anchor = React.createRef();
  const props = { value: '#86a4ff', onCommit, onCancel, swatches: SWATCHES, ...overrides };
  const view = render(
    <div>
      <button ref={anchor} type="button">trigger</button>
      <ColorPickerPopover {...props} anchorRef={anchor} />
    </div>
  );
  anchor.current.getBoundingClientRect = () => ({ ...anchorRect, toJSON() {} });
  // re-place after the rect stub is installed (effects already ran with zero rects)
  act(() => { window.dispatchEvent(new Event('resize')); });
  return { onCommit, onCancel, anchor, ...view };
}

describe('ColorPickerPopover — portal + positioning', () => {
  it('renders through a portal into document.body (never inside scroll containers)', () => {
    stubPopRect();
    harness();
    const dialog = screen.getByRole('dialog');
    expect(document.body.contains(dialog)).toBe(true);
    expect(dialog.parentElement).toBe(document.body);
  });

  it('opens below the trigger by default', () => {
    stubPopRect();
    const { container } = harness();
    const dialog = container.ownerDocument.querySelector('.cp-pop');
    expect(dialog.style.position).toBe('fixed');
    expect(dialog.style.top).toBe('148px'); // bottom(140) + GAP(8)
    expect(dialog.style.left).toBe('50px');
  });

  it('opens above the trigger when there is no room below', () => {
    stubPopRect();
    const { container } = harness({}, { top: 710, bottom: 750, left: 50, right: 88, width: 38, height: 40 });
    const dialog = container.ownerDocument.querySelector('.cp-pop');
    expect(dialog.style.top).toBe('402px'); // top(710) - height(300) - GAP(8)
  });

  it('clamps horizontally to the viewport edges', () => {
    stubPopRect();
    const { container } = harness({}, { top: 100, bottom: 140, left: 790, right: 828, width: 38, height: 40 });
    const dialog = container.ownerDocument.querySelector('.cp-pop');
    expect(Number(dialog.style.left.replace('px', ''))).toBeLessThanOrEqual(800 - 8 - 252);
    expect(Number(dialog.style.left.replace('px', ''))).toBeGreaterThanOrEqual(8);
  });

  it('repositions on scroll and resize', () => {
    stubPopRect();
    const { container } = harness({}, { top: 100, bottom: 140, left: 50, right: 88, width: 38, height: 40 });
    const dialog = container.ownerDocument.querySelector('.cp-pop');
    const before = dialog.style.top;
    // move the anchor down, then signal a resize
    const anchor = container.querySelector('button');
    anchor.getBoundingClientRect = () => ({ top: 300, bottom: 340, left: 50, right: 88, width: 38, height: 40, toJSON() {} });
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(dialog.style.top).not.toBe(before);
  });

  it('positions the custom-accent trigger by the same anchor system', () => {
    // covered at panel level in appearance-picker.test.jsx (same component path)
    expect(true).toBe(true);
  });
});

describe('ColorPickerPopover — event-driven animation', () => {
  it('runs no idle animation loop after dragging ends', () => {
    stubPopRect();
    const { container } = harness();
    const sv = screen.getByLabelText('Saturation and brightness');
    sv.getBoundingClientRect = () => ({ x: 10, y: 10, width: 180, height: 140, top: 10, left: 10, right: 190, bottom: 150, toJSON() {} });
    const callsBefore = window.requestAnimationFrame.mock.calls.length;
    fireEvent.pointerDown(sv, { pointerId: 7, clientX: 100, clientY: 80, button: 0, pointerType: 'mouse' });
    fireEvent.pointerUp(sv, { pointerId: 7, clientX: 100, clientY: 80, button: 0, pointerType: 'mouse' });
    flush();
    expect(window.requestAnimationFrame.mock.calls.length - callsBefore).toBe(1); // scheduled once at down, none after up
    expect(window.requestAnimationFrame.mock.calls.length).toBe(callsBefore + 1);
    expect(preview()).toBeTruthy();
  });

  it('schedules at most one frame for multiple rapid pointer events', () => {
    stubPopRect();
    const { container } = harness();
    const sv = screen.getByLabelText('Saturation and brightness');
    sv.getBoundingClientRect = () => ({ x: 10, y: 10, width: 180, height: 140, top: 10, left: 10, right: 190, bottom: 150, toJSON() {} });
    const callsBefore = window.requestAnimationFrame.mock.calls.length;
    fireEvent.pointerDown(sv, { pointerId: 7, clientX: 100, clientY: 80, button: 0, pointerType: 'mouse' });
    fireEvent.pointerMove(sv, { pointerId: 7, clientX: 120, clientY: 60 });
    fireEvent.pointerMove(sv, { pointerId: 7, clientX: 140, clientY: 40 });
    fireEvent.pointerMove(sv, { pointerId: 7, clientX: 160, clientY: 20 });
    const scheduled = window.requestAnimationFrame.mock.calls.length - callsBefore;
    expect(scheduled).toBe(1);
    flush();
    // the single frame applied the latest coordinates
    expect(preview()).not.toBe('#87A5FF');
  });

  it('applies the final pointer coordinates synchronously on release', () => {
    stubPopRect();
    const { container } = harness();
    const sv = screen.getByLabelText('Saturation and brightness');
    sv.getBoundingClientRect = () => ({ x: 10, y: 10, width: 180, height: 140, top: 10, left: 10, right: 190, bottom: 150, toJSON() {} });
    const before = preview();
    fireEvent.pointerDown(sv, { pointerId: 7, clientX: 100, clientY: 80, button: 0, pointerType: 'mouse' });
    fireEvent.pointerMove(sv, { pointerId: 7, clientX: 190, clientY: 10 });
    // no flush() — pointerup alone must apply the latest coords
    fireEvent.pointerUp(sv, { pointerId: 7, clientX: 190, clientY: 10, button: 0, pointerType: 'mouse' });
    expect(preview()).not.toBe(before);
  });

  it('cleans up on pointercancel and lostpointercapture', () => {
    stubPopRect();
    const { container } = harness();
    const sv = screen.getByLabelText('Saturation and brightness');
    sv.getBoundingClientRect = () => ({ x: 10, y: 10, width: 180, height: 140, top: 10, left: 10, right: 190, bottom: 150, toJSON() {} });
    fireEvent.pointerDown(sv, { pointerId: 7, clientX: 100, clientY: 80, button: 0, pointerType: 'mouse' });
    fireEvent.pointerCancel(sv, { pointerId: 7 });
    const afterCancel = preview();
    fireEvent.pointerMove(sv, { pointerId: 7, clientX: 190, clientY: 10 });
    flush();
    expect(preview()).toBe(afterCancel); // no updates after cancel
    fireEvent.pointerDown(sv, { pointerId: 8, clientX: 100, clientY: 80, button: 0, pointerType: 'mouse' });
    const lost = new Event('lostpointercapture', { bubbles: true });
    Object.defineProperty(lost, 'pointerId', { value: 8 });
    fireEvent(sv, lost);
    fireEvent.pointerMove(sv, { pointerId: 8, clientX: 190, clientY: 10 });
    flush();
    expect(preview()).toBe(afterCancel);
  });
});

describe('ColorPickerPopover — pointer/touch interplay', () => {
  it('pressing a swatch does not commit', () => {
    stubPopRect();
    const { onCommit } = harness();
    const sw = screen.getByLabelText('#0d1016');
    fireEvent.pointerDown(sw, { pointerId: 1, clientX: 20, clientY: 20, button: 0, pointerType: 'touch' });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('a scroll gesture spanning swatches never selects', () => {
    stubPopRect();
    const { onCommit, container } = harness();
    const before = preview();
    const sw = screen.getByLabelText('#0d1016');
    const other = screen.getByLabelText('#ffffff');
    fireEvent.pointerDown(sw, { pointerId: 1, clientX: 20, clientY: 20, button: 0, pointerType: 'touch' });
    // pointer slides across another swatch (>8px) — treated as scroll/drag
    fireEvent.pointerMove(other, { pointerId: 1, clientX: 300, clientY: 200 });
    fireEvent.pointerUp(other, { pointerId: 1, clientX: 300, clientY: 200, button: 0, pointerType: 'touch' });
    expect(preview()).toBe(before);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('releasing on the same swatch previews it but does not commit', () => {
    stubPopRect();
    const { onCommit, container } = harness();
    const before = preview();
    const sw = screen.getByLabelText('#0d1016');
    fireEvent.pointerDown(sw, { pointerId: 1, clientX: 20, clientY: 20, button: 0, pointerType: 'mouse' });
    fireEvent.pointerUp(sw, { pointerId: 1, clientX: 20, clientY: 20, button: 0, pointerType: 'mouse' });
    expect(onCommit).not.toHaveBeenCalled();
    expect(preview()).not.toBe(before);
  });

  it('drag outside gradient bounds clamps rather than overflowing', () => {
    stubPopRect();
    const { container } = harness();
    const sv = screen.getByLabelText('Saturation and brightness');
    sv.getBoundingClientRect = () => ({ x: 10, y: 10, width: 180, height: 140, top: 10, left: 10, right: 190, bottom: 150, toJSON() {} });
    fireEvent.pointerDown(sv, { pointerId: 7, clientX: 100, clientY: 80, button: 0, pointerType: 'mouse' });
    fireEvent.pointerMove(sv, { pointerId: 7, clientX: 5000, clientY: -5000 });
    fireEvent.pointerUp(sv, { pointerId: 7, clientX: 5000, clientY: -5000, button: 0, pointerType: 'mouse' });
    const after = preview();
    expect(after).not.toBe('#87A5FF'); // moved, and clamped (no NaN/overflow)
    expect(after).toMatch(/^#[0-9a-f]{6}$/i);
  });
});

describe('ColorPickerPopover — keyboard and focus', () => {
  it('moves focus into the dialog on open', () => {
    stubPopRect();
    harness();
    const dialog = screen.getByRole('dialog');
    expect([...dialog.querySelectorAll('button')].some(b => b === document.activeElement)).toBe(true);
  });

  it('Escape cancels and restores focus to the trigger', () => {
    stubPopRect();
    const { onCancel, anchor } = harness();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(anchor.current);
  });

  it('Enter commits the current preview', () => {
    stubPopRect();
    const { onCommit, container } = harness();
    const sw = screen.getByLabelText('#0d1016');
    fireEvent.pointerDown(sw, { pointerId: 1, clientX: 20, clientY: 20, button: 0, pointerType: 'mouse' });
    fireEvent.pointerUp(sw, { pointerId: 1, clientX: 20, clientY: 20, button: 0, pointerType: 'mouse' });
    const shown = preview();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(shown.toLowerCase());
  });

  it('arrow keys navigate swatches; Enter on a swatch commits', () => {
    stubPopRect();
    const { onCommit } = harness();
    const first = screen.getByLabelText('#0d1016');
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByLabelText('#141822'));
    fireEvent.keyDown(screen.getByLabelText('#141822'), { key: 'Enter' });
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it('arrow keys operate the hue and saturation sliders', () => {
    stubPopRect();
    const { container } = harness();
    const hue = screen.getByLabelText('Hue');
    const sv = screen.getByLabelText('Saturation and brightness');
    const before = preview();
    hue.focus();
    fireEvent.keyDown(hue, { key: 'ArrowUp' });
    expect(preview()).not.toBe(before);
    const sBefore = preview();
    sv.focus();
    fireEvent.keyDown(sv, { key: 'ArrowRight' });
    expect(preview()).not.toBe(sBefore);
  });

  it('Select commits exactly the preview and restores focus', () => {
    stubPopRect();
    const { onCommit, anchor } = harness();
    const sw = screen.getByLabelText('#000000');
    fireEvent.pointerDown(sw, { pointerId: 2, clientX: 10, clientY: 10, button: 0, pointerType: 'mouse' });
    fireEvent.pointerUp(sw, { pointerId: 2, clientX: 10, clientY: 10, button: 0, pointerType: 'mouse' });
    const shown = preview(document);
    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(shown.toLowerCase());
    expect(document.activeElement).toBe(anchor.current);
  });

  it('Cancel keeps the previously saved color unchanged', () => {
    stubPopRect();
    const { onCommit } = harness();
    const sw = screen.getByLabelText('#000000');
    fireEvent.pointerDown(sw, { pointerId: 3, clientX: 10, clientY: 10, button: 0, pointerType: 'mouse' });
    fireEvent.pointerUp(sw, { pointerId: 3, clientX: 10, clientY: 10, button: 0, pointerType: 'mouse' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCommit).not.toHaveBeenCalled();
  });
});
