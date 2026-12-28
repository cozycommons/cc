import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  MAX_POSTERS, MAX_POSTER_CHARS, POSTER_STORAGE_KEY, capturePoster, findPoster, readPosters, savePoster, wantsPoster,
} from './vodPosters.js';

const JPEG = 'data:image/jpeg;base64,AAAA';
const frame = { videoWidth: 1920, videoHeight: 1080, currentTime: 30, readyState: 4 };

function fakeCanvas({ luma = 120, tainted = false, url = JPEG } = {}) {
  const context = {
    drawImage: vi.fn(),
    getImageData: () => {
      if (tainted) throw new DOMException('tainted', 'SecurityError');
      return { data: new Uint8ClampedArray(320 * 180 * 4).fill(luma) };
    },
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(url);
  return context;
}

beforeEach(() => window.localStorage.clear());
afterEach(() => vi.restoreAllMocks());

it('captures one 16:9 frame per video, cropping other shapes to fill', () => {
  const context = fakeCanvas();
  expect(capturePoster('L', 'a.mp4', { ...frame, videoWidth: 640, videoHeight: 480 })).toBe(true);
  expect(context.drawImage).toHaveBeenCalledWith(expect.anything(), 0, -30, 320, 240);
  expect(findPoster('L', 'a.mp4')).toBe(JPEG);
  expect(findPoster('L')).toBe(JPEG);
  expect(findPoster('L', 'b.mp4')).toBe('');
  expect(capturePoster('L', 'a.mp4', frame)).toBe(false);
});

it('replaces an opening frame once with one from later in the video', () => {
  savePoster('L', 'a.mp4', JPEG, 1);
  expect(wantsPoster('L', 'a.mp4', 5)).toBe(false);
  expect(wantsPoster('L', 'a.mp4', 12)).toBe(true);
  savePoster('L', 'a.mp4', JPEG, 12);
  expect(wantsPoster('L', 'a.mp4', 90)).toBe(false);
});

it('skips black frames, unready videos, tainted canvases and oversized images', () => {
  fakeCanvas({ luma: 4 });
  expect(capturePoster('L', 'a.mp4', frame)).toBe(false);
  fakeCanvas();
  expect(capturePoster('L', 'a.mp4', { ...frame, readyState: 1 })).toBe(false);
  expect(capturePoster('L', 'a.mp4', { ...frame, videoWidth: 0 })).toBe(false);
  fakeCanvas({ tainted: true });
  expect(capturePoster('L', 'a.mp4', frame)).toBe(false);
  fakeCanvas({ url: `data:image/jpeg;base64,${'A'.repeat(MAX_POSTER_CHARS)}` });
  expect(capturePoster('L', 'a.mp4', frame)).toBe(false);
  expect(window.localStorage.getItem(POSTER_STORAGE_KEY)).toBeNull();
});

it('keeps the newest posters up to the cap', () => {
  for (let i = 0; i < MAX_POSTERS + 5; i += 1) savePoster('L', `${i}.mp4`, JPEG, 20, i + 1);
  expect(readPosters()).toHaveLength(MAX_POSTERS);
  expect(findPoster('L', '0.mp4')).toBe('');
  expect(findPoster('L')).toBe(JPEG);
});

it('ignores anything in storage that is not a small JPEG data URL', () => {
  const good = { library: 'L', path: 'a.mp4', data: JPEG, t: 1, at: 1 };
  const stored = (value) => window.localStorage.setItem(POSTER_STORAGE_KEY, JSON.stringify(value));
  stored([
    good,
    { ...good, data: 'https://api.example.test/fridge/c/T0k3n/poster.jpg' },
    { ...good, data: 'data:image/svg+xml;base64,AAAA' },
    { ...good, data: 'javascript:alert(1)' },
    { ...good, path: 5 },
    null,
  ]);
  expect(readPosters()).toEqual([good]);
  stored({ L: good });
  expect(readPosters()).toEqual([]);
  window.localStorage.setItem(POSTER_STORAGE_KEY, '{bad');
  expect(readPosters()).toEqual([]);
  expect(savePoster('L', 'a.mp4', 'https://api.example.test/fridge/c/T0k3n/poster.jpg')).toBe(false);
});

it('shrinks the set when storage is full and survives blocked storage', () => {
  for (let i = 0; i < 20; i += 1) savePoster('L', `${i}.mp4`, JPEG, 20, i + 1);
  const original = Storage.prototype.setItem;
  const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('quota'); });
  set.mockImplementation(function write(...args) { return original.apply(this, args); });
  expect(savePoster('L', 'new.mp4', JPEG, 20, 99)).toBe(true);
  expect(readPosters()).toHaveLength(MAX_POSTERS / 4);
  set.mockImplementation(() => { throw new Error('blocked'); });
  expect(savePoster('L', 'x.mp4', JPEG)).toBe(false);
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
  expect(readPosters()).toEqual([]);
});
