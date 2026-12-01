import { describe, it, expect } from 'vitest';
import { kindOf } from '../src/ui.jsx';

describe('kindOf', () => {
  it('classifies by MIME when specific', () => {
    expect(kindOf({ mime: 'image/png', original_name: 'x' })).toBe('image');
    expect(kindOf({ mime: 'video/mp4', original_name: 'x' })).toBe('video');
    expect(kindOf({ mime: 'audio/mpeg', original_name: 'x' })).toBe('audio');
    expect(kindOf({ mime: 'application/pdf', original_name: 'x' })).toBe('pdf');
    expect(kindOf({ mime: 'application/zip', original_name: 'x' })).toBe('archive');
    expect(kindOf({ mime: 'text/plain', original_name: 'x' })).toBe('doc');
    expect(kindOf({ mime: 'application/octet-stream', original_name: 'x' })).toBe('file');
  });

  it('falls back to extensions when MIME is missing or generic', () => {
    expect(kindOf({ original_name: 'photo.jpeg' })).toBe('image');
    expect(kindOf({ mime: 'application/octet-stream', original_name: 'pic.HEIC' })).toBe('image');
    expect(kindOf({ mime: 'application/octet-stream', original_name: 'video.mkv' })).toBe('video');
    expect(kindOf({ mime: 'application/octet-stream', original_name: 'song.flac' })).toBe('audio');
    expect(kindOf({ mime: 'application/octet-stream', original_name: 'notes.md' })).toBe('doc');
    expect(kindOf({ mime: 'application/octet-stream', original_name: 'data.zip' })).toBe('archive');
    expect(kindOf({ mime: 'application/octet-stream', original_name: 'mystery.bin' })).toBe('file');
  });

  it('keeps kind when both MIME and extension disagree', () => {
    expect(kindOf({ mime: 'application/octet-stream', original_name: 'x.jpg' })).toBe('image');
    expect(kindOf({ mime: 'video/quicktime', original_name: 'x.mp3' })).toBe('video');
    expect(kindOf({ mime: 'audio/wav', original_name: 'x.pdf' })).toBe('audio');
  });

  it('is robust to missing name and mime', () => {
    expect(kindOf({})).toBe('file');
    expect(kindOf({ mime: '', original_name: '' })).toBe('file');
  });
});
