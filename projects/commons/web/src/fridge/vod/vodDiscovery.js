import { compareNatural } from '../fridgeContent.js';
import { resolveVideoOrder } from './vodManifest.js';
import { findPoster } from './vodPosters.js';
import { normalizeText, videosOf } from './vodSearch.js';
import { watchlistKeyForLibrary, watchlistKeyForTitle } from './vodWatchlist.js';

const STUDIO_GENRES = new Set(['Studio Ghibli', 'Pixar & Disney', 'Pixar', 'Disney', 'DreamWorks', 'Ghibli']);

const DECADES = [
  { id: '2020s', label: '2020s', match: (y) => y >= 2020 },
  { id: '2010s', label: '2010s', match: (y) => y >= 2010 && y <= 2019 },
  { id: '2000s', label: '2000s', match: (y) => y >= 2000 && y <= 2009 },
  { id: '1990s', label: '1990s', match: (y) => y >= 1990 && y <= 1999 },
  { id: '1980s', label: '1980s', match: (y) => y >= 1980 && y <= 1989 },
  { id: 'classic', label: 'Classic (<1980)', match: (y) => y > 0 && y < 1980 },
];

function firstVideoPath(item, meta) {
  const videos = resolveVideoOrder(videosOf(meta?.members), meta?.manifest);
  if (videos.length === 0) return null;
  return (videos.find((video) => video.path === item.entry) || videos[0]).path;
}

function hasReadyArtwork(posterPath, artwork) {
  if (!posterPath) return false;
  if (!artwork?.poster) return true;
  return Boolean(artwork.poster(posterPath)?.url);
}

export function buildHeroSlides({
  items,
  unfinished = [],
  newest = [],
  vodMeta = {},
  detailsOf = () => null,
  artwork = null,
  catalog = null,
  titlesPending = false,
  maxSlides = 5,
} = {}) {
  if (!items || maxSlides <= 0) return { pending: false, slides: [] };

  const artworkLoading = artwork?.status === 'loading';
  let slide0 = null;

  if (unfinished.length > 0) {
    const [resume] = unfinished;
    const item = items.find((entry) => entry.library_id === resume.libraryId);
    if (item) {
      if (!vodMeta[resume.libraryId]) return { pending: true, slides: [] };
      slide0 = {
        key: `resume:${item.library_id}:${resume.path}`,
        kind: 'resume',
        item,
        path: resume.path,
        resume,
        watchlistId: watchlistKeyForLibrary(item.library_id),
      };
    }
  }

  if (!slide0) {
    let portrait = null;
    for (const item of newest) {
      const meta = vodMeta[item.library_id];
      if (!meta) return { pending: true, slides: [] };
      const path = firstVideoPath(item, meta);
      if (!path) continue;
      const candidate = {
        key: `vod:${item.library_id}:${path}`,
        kind: 'vod',
        item,
        path,
        resume: null,
        watchlistId: watchlistKeyForLibrary(item.library_id),
      };
      const details = detailsOf ? detailsOf(item) : null;
      if (meta.posterPath || findPoster(item.library_id) || (details?.posterPath && details.wide)) {
        slide0 = candidate;
        break;
      }
      if (artworkLoading) return { pending: true, slides: [] };
      if (details?.posterPath && !portrait) portrait = candidate;
    }
    if (!slide0) slide0 = portrait;
  }

  const slides = [];
  const usedLibraries = new Set();
  const usedSlugs = new Set();
  const usedRails = new Set();

  if (slide0) {
    slides.push(slide0);
    usedLibraries.add(slide0.item.library_id);
    usedSlugs.add(slide0.watchlistId);
    const details = detailsOf ? detailsOf(slide0.item) : null;
    if (details?.rail) usedRails.add(details.rail);
  } else if (titlesPending) {
    return { pending: true, slides: [] };
  }

  for (const item of newest) {
    if (slides.length >= maxSlides) break;
    if (usedLibraries.has(item.library_id)) continue;
    const meta = vodMeta[item.library_id];
    if (!meta) continue;
    const path = firstVideoPath(item, meta);
    if (!path) continue;
    const details = detailsOf ? detailsOf(item) : null;
    const posterReady = Boolean(
      meta.posterUrl
      || findPoster(item.library_id)
      || (details?.posterPath && hasReadyArtwork(details.posterPath, artwork)),
    );
    if (!posterReady) continue;
    const watchlistId = watchlistKeyForLibrary(item.library_id);
    slides.push({
      key: `vod:${item.library_id}:${path}`,
      kind: 'vod',
      item,
      path,
      resume: null,
      watchlistId,
    });
    usedLibraries.add(item.library_id);
    usedSlugs.add(watchlistId);
    if (details?.rail) usedRails.add(details.rail);
  }

  if (catalog?.rails?.length && slides.length < maxSlides) {
    for (const rail of catalog.rails) {
      if (slides.length >= maxSlides) break;
      if (!rail || usedRails.has(rail.id)) continue;
      const eligible = (rail.titles || []).filter((title) => (
        title?.posterPath
        && title.slug
        && !usedSlugs.has(title.slug)
        && !(title.type === 'library' && usedLibraries.has(title.item?.library_id))
      ));
      if (eligible.length === 0) continue;
      const picked = eligible.find((title) => title.playable && hasReadyArtwork(title.posterPath, artwork))
        || eligible.find((title) => title.playable)
        || eligible.find((title) => hasReadyArtwork(title.posterPath, artwork))
        || eligible[0];
      slides.push({
        key: `title:${picked.slug}`,
        kind: 'title',
        title: picked,
        watchlistId: watchlistKeyForTitle(picked),
      });
      usedRails.add(rail.id);
      usedSlugs.add(picked.slug);
      if (picked.type === 'library' && picked.item?.library_id) {
        usedLibraries.add(picked.item.library_id);
      }
    }
  }

  return { pending: false, slides: slides.slice(0, maxSlides) };
}

function franchiseStem(title) {
  const raw = normalizeText(title?.title || '');
  if (!raw) return '';
  const head = raw
    .split(/(?:\s*[:：]\s*|\s+[-–—]\s+)/)[0]
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/\s+(?:part|vol\.?|volume|chapter|film|movie|season)\s*[\divx]+$/i, '')
    .replace(/\s+(?:[ivx]{1,4}|\d{1,3})$/i, '')
    .replace(/\s+(?:and the|the)\s+.*$/i, '')
    .trim();
  return head.length >= 3 ? head : '';
}

function sameFranchise(stemA, stemB) {
  if (!stemA || !stemB) return false;
  if (stemA === stemB) return true;
  if (stemA.length >= 5 && stemB.startsWith(`${stemA} `)) return true;
  if (stemB.length >= 5 && stemA.startsWith(`${stemB} `)) return true;
  return false;
}

export function relatedTitles(target, pool = [], limit = 8) {
  if (!target || !Array.isArray(pool) || limit <= 0) return [];
  const targetStem = franchiseStem(target);
  const targetGenres = Array.isArray(target.genres) ? target.genres : [];
  const scored = [];

  for (const candidate of pool) {
    if (!candidate || candidate === target || (target.slug && candidate.slug === target.slug)) continue;
    let score = 0;
    if (sameFranchise(targetStem, franchiseStem(candidate))) score += 6;
    if (target.rail && candidate.rail && target.rail === candidate.rail) score += 5;
    const candGenres = Array.isArray(candidate.genres) ? candidate.genres : [];
    for (const genre of targetGenres) {
      if (candGenres.includes(genre)) {
        score += STUDIO_GENRES.has(genre) ? 4 : 2;
      }
    }
    if (target.type && candidate.type && target.type === candidate.type) score += 1.5;
    if (candidate.playable) score += 1;
    if (Number.isInteger(target.year) && Number.isInteger(candidate.year) && Math.abs(target.year - candidate.year) <= 8) {
      score += 1;
    }
    if (score >= 3) scored.push({ title: candidate, score });
  }

  scored.sort((a, b) => (
    b.score - a.score
    || (Boolean(b.title.playable) - Boolean(a.title.playable))
    || ((b.title.year || 0) - (a.title.year || 0))
    || compareNatural(a.title.title || '', b.title.title || '')
  ));

  return scored.slice(0, limit).map((entry) => entry.title);
}

function itemKey(item) {
  if (item && typeof item === 'object') {
    return item.slug ?? item.key ?? item.library_id ?? item.id ?? item;
  }
  return item;
}

export function pickSurprise(pool = [], excludeKey = null, rng = Math.random) {
  if (!Array.isArray(pool) || pool.length === 0) return null;
  let candidates = pool;
  if (excludeKey !== null && excludeKey !== undefined && pool.length > 1) {
    const filtered = pool.filter((item) => itemKey(item) !== excludeKey);
    if (filtered.length > 0) candidates = filtered;
  }
  const value = Number(rng());
  const clamped = Number.isFinite(value) ? Math.min(Math.max(value, 0), 0.999999999999) : 0;
  return candidates[Math.floor(clamped * candidates.length)] ?? null;
}

export function decadesOf(titles = []) {
  if (!Array.isArray(titles) || titles.length === 0) return [];
  return DECADES
    .filter((bucket) => titles.some((title) => Number.isInteger(title?.year) && bucket.match(title.year)))
    .map(({ id, label }) => ({ id, label }));
}

export function matchesDecade(title, decadeId) {
  const year = title?.year;
  if (!Number.isInteger(year)) return false;
  const bucket = DECADES.find((entry) => entry.id === decadeId);
  return bucket ? bucket.match(year) : false;
}

export function collectionStats(titles = []) {
  if (!Array.isArray(titles) || titles.length === 0) {
    return { count: 0, yearRange: '', playableCount: 0 };
  }
  let minYear = Infinity;
  let maxYear = -Infinity;
  let playableCount = 0;
  for (const title of titles) {
    if (title?.playable) playableCount += 1;
    if (Number.isInteger(title?.year)) {
      if (title.year < minYear) minYear = title.year;
      if (title.year > maxYear) maxYear = title.year;
    }
  }
  const yearRange = minYear <= maxYear
    ? (minYear === maxYear ? String(minYear) : `${minYear}–${maxYear}`)
    : '';
  return { count: titles.length, yearRange, playableCount };
}
