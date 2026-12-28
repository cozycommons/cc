import { displayTitle, formatTime } from '../fridgeContent.js';
import { describeManifest, videoName, videosOf } from './vodSearch.js';

const LIVE_RE = /\b(?:live|sets?|dj|tour|edc|festival|concert)\b|coachella|boiler room|tomorrowland|lollapalooza/i;

export function isLiveSet(item, manifest, details) {
  if (details?.kind) return details.kind === 'concert';
  return LIVE_RE.test([item.label, manifest?.title, manifest?.subtitle, manifest?.event, ...(manifest?.tags || [])].filter(Boolean).join(' '));
}

export function formatRuntime(seconds) {
  const minutes = Math.floor((Number(seconds) || 0) / 60);
  if (minutes < 1) return formatTime(seconds);
  const hours = Math.floor(minutes / 60);
  return [hours > 0 && `${hours}h`, minutes % 60 > 0 && `${minutes % 60}m`].filter(Boolean).join(' ');
}

export function artFor(details, artwork) {
  const { url, pending } = artwork.poster(details?.posterPath);
  return { wide: details?.wide ? url : '', portrait: details?.wide ? '' : url, pending };
}

export function presentLibrary({ item, path = null, meta, details, artwork }) {
  const manifest = meta?.manifest;
  const title = displayTitle(item, manifest || details);
  const several = path !== null && videosOf(meta?.members).length > 1;
  const art = artFor(details, artwork);
  return {
    title,
    detail: several ? videoName(path, manifest) : describeManifest(manifest, title) || details?.subtitle || '',
    year: Number(manifest?.recorded_at?.slice(0, 4)) || details?.year || null,
    kind: isLiveSet(item, manifest, details) ? 'Live set' : details?.kind === 'show' ? 'Series' : 'Video',
    synopsis: details?.synopsis || '',
    thumbIds: [],
    ...art,
    wide: meta?.posterUrl || art.wide,
    portrait: meta?.posterUrl ? '' : art.portrait,
  };
}

export function presentPlayable({ name, detail, title, entry }, artwork) {
  return {
    title: name,
    detail,
    year: title?.year || null,
    kind: title?.type === 'movie' ? 'Movie' : 'Series',
    synopsis: title?.synopsis || '',
    thumbIds: [entry.id],
    ...artFor(title, artwork),
  };
}
