import { getUrl } from '../api.js';
import { openWaitingTab } from '../newTab.js';

export const PROBLEMS = {
  cache_full: 'The hot cache is full of pinned or thawing files. Unpin or evict something, then try again.',
  pin_limit: 'Pinned files may use at most half the cache. Unpin something first.',
  too_large: 'This file is larger than the hot cache allows.',
  thawing: 'Still thawing. Trying again shortly.',
  not_found: 'This item is no longer in your library.',
  unauthenticated: 'Sign in again to open your library.',
  forbidden: 'Only the owner can open this library.',
  rate_limited: 'Too many requests. Wait a minute and try again.',
};

export const problem = (err) => PROBLEMS[err?.code] || (err instanceof TypeError ? 'Could not connect. Check your internet, then try again.' : err?.code ? `Something went wrong (${err.code}). Try again.` : err?.message || 'Something went wrong. Try again.');

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
export function formatBytes(value) {
  let size = Number(value) || 0;
  let unit = 0;
  while (size >= 1024 && unit < UNITS.length - 1) { size /= 1024; unit += 1; }
  return `${unit === 0 ? size : size.toFixed(size < 10 ? 1 : 0)} ${UNITS[unit]}`;
}

export function libraryTitle(label) {
  const topic = /^sprout-canto-mando-(.+)$/.exec(label)?.[1];
  if (!topic) return label;
  return `Sprout ${topic.split('-').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')}`;
}

export function isAppOwnedLibrary(item) {
  if (!item) return false;
  return Boolean(item.app) || libraryTitle(item.label || '') !== (item.label || '');
}

export function displayTitle(item, vod) {
  if (vod && typeof vod.title === 'string' && vod.title.trim()) return vod.title.trim();
  const label = String(item?.label ?? '');
  const mapped = libraryTitle(label);
  if (mapped !== label) return mapped;
  if (/^[a-z0-9]+(-[a-z0-9]+)+$/.test(label)) {
    return label.split('-').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
  }
  return label;
}

const NOISE_BRACKET_RE = /\s*[[(][^\]()]*?(?:\b(?:2160|1440|1080|720|480)[pi]\b|\b4k\b|\b(?:x264|x265|h\.?264|h\.?265|hevc|av1|aac|flac|opus|web-?dl|webrip|bluray|bdrip|remux|10bit|8bit)\b|\b[0-9a-f]{8}\b)[^\]()]*[\])]/gi;

export function videoTitle(path) {
  const raw = String(path || '');
  const base = raw.split('/').pop() || raw;
  let stem = base.replace(/\.[^.]+$/, '');
  stem = stem.replace(/^\s*\[[^\]]+\]\s*/, '');
  stem = stem.replace(NOISE_BRACKET_RE, '');
  stem = stem.replace(/_/g, ' ');
  if (!stem.includes(' ')) stem = stem.replace(/\./g, ' ');
  stem = stem.replace(/\s+/g, ' ').trim();
  return stem || base;
}

export function formatTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export const compareNatural = (a, b) => naturalCollator.compare(String(a || ''), String(b || ''));

export function contentBase(baseUrl) {
  if (typeof baseUrl !== 'string') return null;
  let url;
  try { url = new URL(baseUrl); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
  if (!/\/fridge\/c\/(?!\.{1,2}\/)[A-Za-z0-9_.=-]+\/$/.test(url.pathname)) return null;
  return url.href;
}

export function memberUrl(baseUrl, path) {
  const base = contentBase(baseUrl);
  if (!base || typeof path !== 'string') return null;
  if (path === '') return base;
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || /^(\.|%2e){1,2}$/i.test(segment))) return null;
  const url = base + segments.map(encodeURIComponent).join('/');
  return new URL(url).href.startsWith(base) ? url : null;
}

export function downloadUrl(baseUrl, path) {
  const url = memberUrl(baseUrl, path);
  return url ? `${url}?download=1` : null;
}

export function servedOnApiOrigin(baseUrl, apiUrl) {
  try { return new URL(baseUrl).origin === new URL(apiUrl).origin; } catch { return true; }
}

export function mediaKind(contentType) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  if (/^image\/(png|jpeg|gif|webp|avif)$/.test(type)) return 'image';
  if (type === 'application/pdf') return 'pdf';
  return 'file';
}

export function openInNewTab(urlPromise) {
  const opened = openWaitingTab();
  return urlPromise.then((url) => {
    if (!url) { opened?.close(); return false; }
    if (opened) opened.location.href = url;
    else window.open(url, '_blank', 'noopener,noreferrer');
    return true;
  }, (err) => { opened?.close(); throw err; });
}

export const NO_CONTENT_ORIGIN = 'Sites and games open only once Cozy Fridge has its own content origin. This server has not set one up yet, so only media plays here.';

export function openEntry(ticket, item) {
  return openInNewTab(ticket(item.library_id).then((base) => {
    if (servedOnApiOrigin(base, getUrl())) return null;
    const url = memberUrl(base, item.entry || '');
    if (!url) throw new Error('This entry has a path the browser cannot open safely.');
    return url;
  }));
}
