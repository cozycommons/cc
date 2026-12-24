import { compareNatural, displayTitle, formatBytes, libraryTitle, mediaKind, videoTitle } from '../fridgeContent.js';

export const SORTS = {
  recent: 'Recently added',
  watched: 'Recently watched',
  title: 'A–Z',
  largest: 'Largest',
};

export function normalizeText(value) {
  return String(value ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

export const searchWords = (query) => normalizeText(query).split(/\s+/).filter(Boolean);
export const matchesWords = (words, text) => words.every((word) => text.includes(word));

const isVideo = (member) => mediaKind(member.content_type) === 'video';
export const videosOf = (members) => (members || []).filter(isVideo);

export function videoName(path, manifest) {
  return manifest?.videos?.find((video) => video.path === path)?.title || videoTitle(path);
}

export function libraryText(item, meta) {
  const manifest = meta?.manifest;
  const videos = videosOf(meta?.members);
  return normalizeText([
    displayTitle(item, manifest),
    item.label,
    libraryTitle(item.label || ''),
    manifest?.subtitle,
    manifest?.event,
    manifest?.venue,
    manifest?.recorded_at,
    ...(manifest?.tags || []),
    item.owner_name,
    videos.length === 1 && videos[0].path,
  ].filter(Boolean).join(' '));
}

const SUPPORT_FILE_RE = /(?:^|\/)(?:vod\.json|screening\.json|catalog\.json|(?:poster|cover)\.(?:webp|jpe?g|png))$|\.vtt$/i;

export function libraryHits(item, meta) {
  if (item.kind !== 'media' || !meta?.members) return [];
  const { manifest, members } = meta;
  const parent = displayTitle(item, manifest);
  const videos = videosOf(members);
  const context = ` ${libraryText(item, meta).replace(/[^\p{L}\p{N}]+/gu, ' ')}`;
  const hits = [];
  const add = (kind, path, time, title, detail, extra = '') => {
    const own = normalizeText(`${title} ${extra}`);
    hits.push({ key: `${item.library_id}:${path}:${time ?? ''}`, kind, item, path, time, title, detail, own, context });
  };
  for (const member of members) {
    if (SUPPORT_FILE_RE.test(member.path)) continue;
    if (isVideo(member)) {
      if (videos.length > 1) add('video', member.path, null, videoName(member.path, manifest), parent, member.path);
    } else {
      add('file', member.path, null, member.path.split('/').pop() || member.path, `${parent} · ${formatBytes(member.size)}`, member.path);
    }
  }
  const tracks = [
    ...(videos.length === 1 ? [[videos[0].path, manifest?.chapters || []]] : []),
    ...(manifest?.videos || []).map((video) => [video.path, video.chapters || []]),
  ];
  for (const [path, chapters] of tracks) {
    for (const chapter of chapters) {
      add('chapter', path, chapter.time, chapter.title, [chapter.artist, parent].filter(Boolean).join(' · '), chapter.artist || '');
    }
  }
  return hits;
}

const HIT_ORDER = { chapter: 0, video: 1, episode: 1, file: 2 };

export function searchHits(hits, words) {
  if (words.length === 0) return [];
  const ownMatches = (hit) => words.filter((word) => hit.own.includes(word)).length;
  return hits
    .filter((hit) => ownMatches(hit) > 0 && words.every((word) => hit.own.includes(word) || hit.context.includes(` ${word}`)))
    .sort((a, b) => ownMatches(b) - ownMatches(a) || HIT_ORDER[a.kind] - HIT_ORDER[b.kind]);
}

export function lastWatchedAt(history, libraryId, path = null) {
  const bucket = history[libraryId];
  if (!bucket) return 0;
  if (path !== null) return bucket[path]?.at || 0;
  return Math.max(0, ...Object.values(bucket).map((entry) => entry.at));
}

export function sortLibraries(items, sort, metas, history) {
  const added = (item) => Date.parse(item.published_at) || 0;
  const byAdded = (a, b) => added(b) - added(a);
  const compare = {
    recent: byAdded,
    watched: (a, b) => lastWatchedAt(history, b.library_id) - lastWatchedAt(history, a.library_id) || byAdded(a, b),
    title: (a, b) => compareNatural(displayTitle(a, metas[a.library_id]?.manifest), displayTitle(b, metas[b.library_id]?.manifest)),
    largest: (a, b) => b.bytes - a.bytes,
  }[sort];
  return [...items].sort(compare);
}

export function describeManifest(manifest, title) {
  const said = normalizeText(`${title} ${manifest?.subtitle || ''}`);
  const event = manifest?.event && searchWords(manifest.event).every((word) => said.includes(word.replace(/[^\p{L}\p{N}]+$/u, '')))
    ? ''
    : manifest?.event;
  return [manifest?.subtitle, event].filter(Boolean).join(' · ');
}

export function chapterCount(manifest, path = null) {
  const own = manifest?.videos?.find((video) => video.path === path)?.chapters?.length;
  return own || manifest?.chapters?.length || 0;
}

export function stateBadge(item, members, cacheItems) {
  const relevant = [];
  if (Array.isArray(members) && members.length > 0) {
    const videos = videosOf(members);
    relevant.push(...(videos.length > 0 ? videos : members));
  } else if (!item.shared && Array.isArray(cacheItems)) {
    relevant.push(...cacheItems.filter((entry) => entry.library_id === item.library_id));
  }
  if (relevant.length === 0) return { label: 'Cold', tone: 'cold' };

  const filling = relevant.find((member) => member.state === 'filling' || member.state === 'queued');
  if (filling) {
    const pct = filling.state === 'filling' && filling.size > 0 && filling.bytes_ready > 0
      ? Math.min(99, Math.floor((filling.bytes_ready / filling.size) * 100))
      : null;
    return { label: pct !== null ? `Thawing ${pct}%` : 'Thawing', tone: 'thawing' };
  }
  if (relevant.some((member) => member.pinned)) return { label: 'Pinned', tone: 'pinned' };
  const hotCount = relevant.filter((member) => member.state === 'hot').length;
  if (hotCount === relevant.length) {
    return Array.isArray(members) || hotCount >= item.member_count
      ? { label: 'Ready', tone: 'ready' }
      : { label: `${hotCount} ready`, tone: 'ready' };
  }
  if (hotCount > 0) return { label: `${hotCount} of ${relevant.length} ready`, tone: 'ready' };
  return { label: 'Cold', tone: 'cold' };
}
