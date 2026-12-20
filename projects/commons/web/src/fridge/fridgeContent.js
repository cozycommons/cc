import { getUrl } from '../api.js';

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

export const problem = (err) => PROBLEMS[err?.code] || (err?.code ? `Something went wrong (${err.code}). Try again.` : err?.message || 'Something went wrong. Try again.');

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
  const opened = window.open('', '_blank');
  if (opened) opened.opener = null;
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
