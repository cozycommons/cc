import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_RESUME_ENTRIES,
  RESUME_STORAGE_KEY,
  clearResume,
  getResume,
  latestUnfinished,
  readPlaybackSpeed,
  readResumeStore,
  savePlaybackSpeed,
  saveResume,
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
});
