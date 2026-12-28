import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BOOKMARKS_STORAGE_KEY,
  MAX_BOOKMARKS_PER_VIDEO,
  MAX_BOOKMARKS_TOTAL,
  addBookmark,
  readBookmarks,
  removeBookmark,
  renameBookmark,
} from './vodBookmarks.js';

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('vodBookmarks', () => {
  it('adds, sorts by timestamp, renames, and removes bookmarks', () => {
    const first = addBookmark('L1', 'set.mp4', { t: 240.8, label: 'Drop' }, 100);
    expect(first.created).toMatchObject({ t: 240, label: 'Drop', at: 100 });

    const second = addBookmark('L1', 'set.mp4', { t: 30, label: 'Intro\u202e' }, 200);
    expect(second.bookmarks.map((b) => [b.t, b.label])).toEqual([
      [30, 'Intro'],
      [240, 'Drop'],
    ]);

    const renamed = renameBookmark('L1', 'set.mp4', first.created.id, 'Main Drop');
    expect(renamed.find((b) => b.id === first.created.id)?.label).toBe('Main Drop');

    const remaining = removeBookmark('L1', 'set.mp4', second.created.id);
    expect(remaining.map((b) => b.id)).toEqual([first.created.id]);
    expect(readBookmarks('L1', 'set.mp4')).toHaveLength(1);
  });

  it('rejects invalid input and recovers from corrupt or blocked storage', () => {
    expect(addBookmark('L1', 'set.mp4', { t: -5, label: 'Bad' }).created).toBeNull();
    expect(addBookmark('', 'set.mp4', { t: 10, label: 'No lib' }).created).toBeNull();

    window.localStorage.setItem(BOOKMARKS_STORAGE_KEY, '{corrupt');
    expect(readBookmarks('L1', 'set.mp4')).toEqual([]);

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(readBookmarks('L1', 'set.mp4')).toEqual([]);
    expect(() => addBookmark('L1', 'set.mp4', { t: 10, label: 'Blocked' })).not.toThrow();
  });

  it('enforces per-video and global bookmark limits', () => {
    for (let i = 0; i < MAX_BOOKMARKS_PER_VIDEO + 10; i += 1) {
      addBookmark('L1', 'v0.mp4', { t: i * 10, label: `B${i}` }, 1000 + i);
    }
    const perVideo = readBookmarks('L1', 'v0.mp4');
    expect(perVideo).toHaveLength(MAX_BOOKMARKS_PER_VIDEO);
    expect(perVideo.some((b) => b.label === 'B0')).toBe(false);
    expect(perVideo.some((b) => b.label === `B${MAX_BOOKMARKS_PER_VIDEO + 9}`)).toBe(true);

    window.localStorage.clear();
    const videosNeeded = Math.ceil((MAX_BOOKMARKS_TOTAL + 20) / MAX_BOOKMARKS_PER_VIDEO);
    let at = 1;
    for (let v = 0; v < videosNeeded; v += 1) {
      for (let i = 0; i < MAX_BOOKMARKS_PER_VIDEO; i += 1) {
        addBookmark('L2', `v${v}.mp4`, { t: i, label: `V${v}-${i}` }, at);
        at += 1;
      }
    }
    let total = 0;
    for (let v = 0; v < videosNeeded; v += 1) {
      total += readBookmarks('L2', `v${v}.mp4`).length;
    }
    expect(total).toBe(MAX_BOOKMARKS_TOTAL);
  });
});
