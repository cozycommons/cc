import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTOPLAY_STORAGE_KEY,
  CAPTIONS_STORAGE_KEY,
  MAX_RESUME_ENTRIES,
  RESUME_STORAGE_KEY,
  SPEED_OPTIONS,
  THEATER_MODE_STORAGE_KEY,
  clearResume,
  getResume,
  latestUnfinished,
  listUnfinished,
  markWatched,
  readAutoplay,
  readCaptionPref,
  readPlaybackSpeed,
  readResumeStore,
  readTheaterMode,
  saveAutoplay,
  saveCaptionPref,
  savePlaybackSpeed,
  saveResume,
  saveTheaterMode,
  toggleWatched,
  watchedCount,
} from './vodResume.js';

beforeEach(() => {
  window.localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('vodResume', () => {
  it('saves, restores, ignores under 15s, and marks near-end as completed', () => {
    expect(saveResume('L1', 'a.mp4', 10, 3600, 100)).toBeNull();
    expect(getResume('L1', 'a.mp4')).toBeNull();

    saveResume('L1', 'a.mp4', 120, 3600, 200);
    expect(getResume('L1', 'a.mp4')).toEqual({ t: 120, d: 3600, at: 200, done: false });
    expect(latestUnfinished(['L1', 'L2'])).toEqual({ libraryId: 'L1', path: 'a.mp4', t: 120, d: 3600, at: 200, done: false });

    saveResume('L1', 'a.mp4', 3500, 3600, 300);
    expect(getResume('L1', 'a.mp4')).toEqual({ t: 0, d: 3600, at: 300, done: true });
    expect(latestUnfinished(['L1'])).toBeNull();

    clearResume('L1', 'a.mp4');
    expect(getResume('L1', 'a.mp4')).toBeNull();
  });

  it('caps stored entries at 200 newest', () => {
    for (let i = 0; i < MAX_RESUME_ENTRIES + 15; i += 1) {
      saveResume('L1', `v${i}.mp4`, 60, 1000, 1000 + i);
    }
    const store = readResumeStore();
    expect(Object.keys(store.L1)).toHaveLength(MAX_RESUME_ENTRIES);
    expect(store.L1['v0.mp4']).toBeUndefined();
    expect(store.L1[`v${MAX_RESUME_ENTRIES + 14}.mp4`]).toBeDefined();
  });

  it('recovers from corrupt JSON and blocked storage', () => {
    window.localStorage.setItem(RESUME_STORAGE_KEY, '{broken');
    expect(readResumeStore()).toEqual({});

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(readResumeStore()).toEqual({});
    expect(() => saveResume('L1', 'a.mp4', 50, 500)).not.toThrow();
    expect(readPlaybackSpeed()).toBe(1);
    expect(() => savePlaybackSpeed(1.5)).not.toThrow();
  });

  it('persists valid playback speed only', () => {
    savePlaybackSpeed(1.5);
    expect(readPlaybackSpeed()).toBe(1.5);
    savePlaybackSpeed(9);
    expect(readPlaybackSpeed()).toBe(1.5);
  });

  it('supports expanded speeds, watched toggles, counts, and preferences', () => {
    expect(SPEED_OPTIONS).toEqual([0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]);
    savePlaybackSpeed(0.5);
    expect(readPlaybackSpeed()).toBe(0.5);
    savePlaybackSpeed(1.75);
    expect(readPlaybackSpeed()).toBe(1.75);

    expect(markWatched('L1', 'ep1.mp4', 1800.9, 500)).toEqual({ t: 0, d: 1800, at: 500, done: true });
    expect(getResume('L1', 'ep1.mp4')).toEqual({ t: 0, d: 1800, at: 500, done: true });
    expect(watchedCount(readResumeStore(), 'L1', ['ep1.mp4', 'ep2.mp4'])).toEqual({ watched: 1, total: 2 });

    expect(toggleWatched('L1', 'ep1.mp4')).toEqual({ done: false });
    expect(getResume('L1', 'ep1.mp4')).toBeNull();
    expect(toggleWatched('L1', 'ep2.mp4', 0, 600)).toEqual({ done: true });
    expect(getResume('L1', 'ep2.mp4')).toEqual({ t: 0, d: 1, at: 600, done: true });

    expect(readTheaterMode()).toBe(false);
    saveTheaterMode(true);
    expect(window.localStorage.getItem(THEATER_MODE_STORAGE_KEY)).toBe('1');
    expect(readTheaterMode()).toBe(true);

    expect(readAutoplay()).toBe(true);
    saveAutoplay(false);
    expect(window.localStorage.getItem(AUTOPLAY_STORAGE_KEY)).toBe('0');
    expect(readAutoplay()).toBe(false);

    expect(readCaptionPref()).toBe('');
    saveCaptionPref('en');
    expect(window.localStorage.getItem(CAPTIONS_STORAGE_KEY)).toBe('en');
    expect(readCaptionPref()).toBe('en');
  });

  it('keeps 1-per-library by default and returns all unfinished paths for multi-title libraries', () => {
    saveResume('SINGLE', 'a.mp4', 60, 1000, 100);
    saveResume('SINGLE', 'b.mp4', 80, 1000, 200);
    saveResume('MULTI', 'm1.mp4', 60, 1000, 150);
    saveResume('MULTI', 'm2.mp4', 90, 1000, 300);

    const store = readResumeStore();
    expect(listUnfinished(store, ['SINGLE', 'MULTI']).map((x) => `${x.libraryId}:${x.path}`)).toEqual([
      'MULTI:m2.mp4',
      'SINGLE:b.mp4',
    ]);
    expect(listUnfinished(store, ['SINGLE', 'MULTI'], new Set(['MULTI'])).map((x) => `${x.libraryId}:${x.path}`)).toEqual([
      'MULTI:m2.mp4',
      'SINGLE:b.mp4',
      'MULTI:m1.mp4',
    ]);
  });

  it('caches readResumeStore by raw string and reflects direct localStorage mutations immediately', () => {
    saveResume('L1', 'a.mp4', 60, 1000, 100);
    const first = readResumeStore();
    const second = readResumeStore();
    expect(second).toBe(first);

    window.localStorage.setItem(
      RESUME_STORAGE_KEY,
      JSON.stringify({ L2: { 'b.mp4': { t: 90, d: 500, at: 999, done: false } } }),
    );
    const updated = readResumeStore();
    expect(updated).not.toBe(first);
    expect(updated.L2['b.mp4']).toEqual({ t: 90, d: 500, at: 999, done: false });
  });
});
