import { describe, expect, it } from 'vitest';
import { sanitizeFilename } from '../src/shared/filename';

describe('sanitizeFilename', () => {
  it('strips Windows-illegal characters, control chars, and leading slashes', () => {
    expect(sanitizeFilename('///\\<My>: "Cool" /Video\\|?*\x00\x1fName', 'mp4')).toBe(
      'My Cool VideoName.mp4',
    );
  });

  it('trims trailing dots and spaces and collapses repeated whitespace', () => {
    expect(sanitizeFilename('  My   Awesome   Video...   ', 'mp4')).toBe(
      'My Awesome Video.mp4',
    );
    expect(sanitizeFilename('Title\t\n  With   Spaces.. . ', 'webm')).toBe(
      'Title With Spaces.webm',
    );
  });

  it('caps stem length to 120 characters without leaving trailing dots or spaces', () => {
    const longTitle = `${'a'.repeat(118)} .${'b'.repeat(30)}`;
    const result = sanitizeFilename(longTitle, 'mp4');
    expect(result.endsWith('.mp4')).toBe(true);
    const stem = result.slice(0, -'.mp4'.length);
    expect(stem.length).toBeLessThanOrEqual(120);
    expect(stem).toBe('a'.repeat(118));
  });

  it('uses fallback when stem is empty or only illegal/symbol characters', () => {
    expect(sanitizeFilename('', 'mp4')).toBe('video.mp4');
    expect(sanitizeFilename('   ...   ', 'mp4')).toBe('video.mp4');
    expect(sanitizeFilename('<>:"/\\|?*\x00\x0a', 'webm')).toBe('video.webm');
    expect(sanitizeFilename('???', 'mp3', 'audio-track')).toBe('audio-track.mp3');
  });

  it('avoids reserved Windows device names (case-insensitive)', () => {
    for (const reserved of ['CON', 'prn', 'Aux', 'NUL', 'COM1', 'com9', 'LPT1', 'lpt9']) {
      const result = sanitizeFilename(reserved, 'mp4');
      expect(result.toLowerCase()).not.toBe(`${reserved.toLowerCase()}.mp4`);
      expect(result.endsWith('.mp4')).toBe(true);
      expect(result.length).toBeGreaterThan(`${reserved}.mp4`.length);
    }
  });

  it('handles extension with or without leading dot and avoids doubling extension', () => {
    expect(sanitizeFilename('Clip', '.mp4')).toBe('Clip.mp4');
    expect(sanitizeFilename('Clip', 'mp4')).toBe('Clip.mp4');
    expect(sanitizeFilename('Clip.mp4', 'mp4')).toBe('Clip.mp4');
    expect(sanitizeFilename('Clip.MP4', '.mp4')).toBe('Clip.MP4'.replace(/\.MP4$/i, '.mp4'));
    expect(sanitizeFilename('Song.mp3', '.mp3')).toBe('Song.mp3');
    expect(sanitizeFilename('.mp4', 'mp4')).toBe('video.mp4');
  });
});
