import { useSyncExternalStore } from 'react';

export const POSTER_STORAGE_KEY = 'cozy-fridge:posters:v1';
export const MAX_POSTERS = 40;
export const MAX_POSTER_CHARS = 40_000;
export const POSTER_WIDTH = 320;
export const POSTER_HEIGHT = 180;

const SETTLED_SECONDS = 10;
const MIN_LUMA = 18;
const DATA_URL_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/;

const listeners = new Set();
let lastRaw = null;
let lastEntries = [];

function validEntry(entry) {
  return Boolean(entry) && typeof entry === 'object'
    && typeof entry.library === 'string' && entry.library !== ''
    && typeof entry.path === 'string' && entry.path !== ''
    && typeof entry.data === 'string' && entry.data.length <= MAX_POSTER_CHARS && DATA_URL_RE.test(entry.data)
    && Number.isFinite(entry.t) && Number.isFinite(entry.at);
}

export function readPosters() {
  let raw;
  try {
    raw = window.localStorage.getItem(POSTER_STORAGE_KEY);
  } catch {
    return [];
  }
  if (raw === lastRaw) return lastEntries;
  let parsed = [];
  try {
    parsed = JSON.parse(raw || '[]');
  } catch {
    parsed = [];
  }
  lastRaw = raw;
  lastEntries = Array.isArray(parsed)
    ? parsed.filter(validEntry).sort((a, b) => b.at - a.at).slice(0, MAX_POSTERS)
    : [];
  return lastEntries;
}

export function findPoster(library, path = null) {
  const found = readPosters().find((entry) => entry.library === library && (path === null || entry.path === path));
  return found ? found.data : '';
}

export function wantsPoster(library, path, t = Infinity) {
  const held = readPosters().find((entry) => entry.library === library && entry.path === path);
  return !held || (held.t < SETTLED_SECONDS && t >= SETTLED_SECONDS);
}

export function savePoster(library, path, data, t = 0, at = Date.now()) {
  const entry = { library, path, data, t, at };
  if (!validEntry(entry)) return false;
  const kept = readPosters().filter((held) => held.library !== library || held.path !== path);
  for (const limit of [MAX_POSTERS, MAX_POSTERS / 4]) {
    try {
      window.localStorage.setItem(POSTER_STORAGE_KEY, JSON.stringify([entry, ...kept].slice(0, limit)));
      for (const listener of listeners) listener();
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

function averageLuma(pixels) {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < pixels.length; i += 64) {
    sum += 0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
    count += 1;
  }
  return count ? sum / count : 0;
}

export function capturePoster(library, path, video) {
  try {
    const { videoWidth, videoHeight, currentTime, readyState } = video;
    if (!videoWidth || !videoHeight || readyState < 2 || !wantsPoster(library, path, currentTime)) return false;
    const canvas = document.createElement('canvas');
    canvas.width = POSTER_WIDTH;
    canvas.height = POSTER_HEIGHT;
    const context = canvas.getContext('2d');
    const scale = Math.max(POSTER_WIDTH / videoWidth, POSTER_HEIGHT / videoHeight);
    const width = videoWidth * scale;
    const height = videoHeight * scale;
    context.drawImage(video, (POSTER_WIDTH - width) / 2, (POSTER_HEIGHT - height) / 2, width, height);
    if (averageLuma(context.getImageData(0, 0, POSTER_WIDTH, POSTER_HEIGHT).data) < MIN_LUMA) return false;
    for (const quality of [0.72, 0.5, 0.3]) {
      const url = canvas.toDataURL('image/jpeg', quality);
      if (url.length <= MAX_POSTER_CHARS) return savePoster(library, path, url, currentTime);
    }
    return false;
  } catch {
    // A cross-origin frame without CORS taints the canvas; keep the generated artwork.
    return false;
  }
}

function subscribe(listener) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

export function useCapturedPoster(library, path = null) {
  return useSyncExternalStore(subscribe, () => findPoster(library, path), () => '');
}
