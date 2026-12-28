import { compareNatural, videoTitle } from '../fridgeContent.js';
import { cleanText } from './vodManifest.js';
import { normalizeText } from './vodSearch.js';

export const SCREENING_PATH = 'screening.json';
export const MAX_ENTRIES = 20_000;

const MAX_TITLE = 500;
const DRIVE_ID_RE = /^[\w-]{10,150}$/;
const FILE_RE = /^[\w-]+\.mp4$/i;
const VIDEO_NAME_RE = /\.(?:mp4|m4v|mkv|mov|avi|webm|ts|wmv|rmvb|rm)$/i;
const KINDS = new Set(['Movie', 'TV', 'Other']);
const MAX_THUMBS = 4;
const MIN_COLLECTION = 4;
const NO_THUMB_RE = /\.(?:rmvb|rm)$/i;
const SHARP_THUMB_RE = /\.(?:mp4|m4v|mkv)$/i;
const EPISODE_RE = /\[?\bS(\d{1,2})[ .]?E(\d{1,4})(?![\da-z])\]?/i;
const SEASON_RE = /\bSeason (\d{1,2})\b/i;
const QUALITY_TAG_RE = /\s*【[^】]*\d{3,4}P[^】]*】\s*/gi;
const RELEASE_TAIL_RE = /[\s.,([_-]+(?:(?:2160|1080|720|480)[pi]|BD ?\d{3,4}[Px]|BD x26[45]|BluRay|BDRip|BDx26[45]|DVDRip|WEB-?DL|WEBRip|WEB \d{3,4}x)(?![a-z]).*$/i;
const SITE_TAIL_RE = /\s*(?:(?:高清)?在线观看|線上看|- video Dailymotion).*$/;
const AUDIO_TAIL_RE = /\s*-\s*a\([A-Z]+\)\s*s\([A-Z]+\)$/;
const SHELF_RE = /^Movies\s*-\s*/i;

export const LOOSE_MOVIES = 'Classics & Other';

export const hasScreening = (members) => Boolean(members?.some((member) => member.path === SCREENING_PATH));

export function driveUrl(id) {
  return typeof id === 'string' && DRIVE_ID_RE.test(id) ? `https://drive.google.com/file/d/${id}/view` : null;
}

export function driveThumbUrl(id, width = 480) {
  if (typeof id !== 'string' || !DRIVE_ID_RE.test(id)) return null;
  const size = Number.isInteger(width) && width >= 16 && width <= 2048 ? width : 480;
  return `https://lh3.googleusercontent.com/d/${id}=w${size}`;
}

export function catalogTitle(raw) {
  if (!VIDEO_NAME_RE.test(raw)) return raw;
  let title = videoTitle(raw);
  if (title.startsWith('[')) {
    title = raw.replace(/\.[^.]+$/, '').replace(/[[\]_]+/g, ' ').replace(/\b(?:tvb|dvdrip)\b/gi, '').replace(/\s+/g, ' ').trim() || title;
  }
  const clean = title
    .replace(QUALITY_TAG_RE, ' ')
    .replace(RELEASE_TAIL_RE, '')
    .replace(SITE_TAIL_RE, '')
    .replace(AUDIO_TAIL_RE, '')
    .replace(/^TVBOXNOW\s+/, '')
    .trim();
  const spaced = clean.includes(' ') ? clean : clean.replace(/\./g, ' ');
  return spaced.length > 1 ? spaced : title;
}

export function parseScreening(text, members = []) {
  let rows;
  try {
    rows = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  const videos = new Map(members.map((member) => [member.path, member]));
  const seen = new Set();
  const entries = [];
  for (const row of rows.slice(0, MAX_ENTRIES)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const { id, kind, file } = row;
    if (!driveUrl(id) || seen.has(id) || !KINDS.has(kind) || typeof row.group !== 'string') continue;
    if (file !== undefined && (typeof file !== 'string' || !FILE_RE.test(file))) continue;
    const rawTitle = cleanText(row.title, MAX_TITLE);
    if (!rawTitle) continue;
    seen.add(id);
    const title = catalogTitle(rawTitle);
    const group = cleanText(row.group, MAX_TITLE) || '';
    entries.push({
      id,
      raw: rawTitle,
      title,
      group,
      kind,
      member: (file && videos.get(file)) || null,
      text: normalizeText(`${title} ${rawTitle} ${group} ${kind === 'Movie' ? 'movie film' : kind}`),
    });
  }
  return entries;
}

export function catalogManifest(entries) {
  return {
    version: 1,
    title: 'Movies & TV',
    tags: [],
    chapters: [],
    videos: entries.filter((entry) => entry.member).map((entry) => ({ path: entry.member.path, title: entry.title })),
  };
}

export function pickThumbIds(entries) {
  const usable = entries.filter((entry) => !NO_THUMB_RE.test(entry.raw));
  const sharp = usable.filter((entry) => SHARP_THUMB_RE.test(entry.raw));
  const pool = sharp.length > 0 ? sharp : usable;
  const spread = [0, 1, Math.floor(pool.length / 4), Math.floor(pool.length / 2)].map((at) => pool[at]);
  const ids = [...entries.filter((entry) => entry.member), ...spread, ...pool.slice(0, MAX_THUMBS), ...usable.slice(0, MAX_THUMBS)]
    .filter(Boolean)
    .map((entry) => entry.id);
  return [...new Set(ids)].slice(0, MAX_THUMBS);
}

const groupPath = (group) => group.split(/\s*\/\s*/).map((part) => part.replace(/\s+/g, ' ').trim()).filter(Boolean);

const baseName = (name) => normalizeText(name.split(/\s+-\s+/)[0].replace(/\s*\([^)]*\)/g, '')).trim();

function withoutPrefixBase(text, base, needsSeparator) {
  if (!base) return text;
  const norm = normalizeText(text);
  if (!norm.startsWith(base)) return text;
  const stripAt = (end) => {
    const rest = text.slice(end);
    if (needsSeparator ? !/^\s*[-–:：·]/.test(rest) : /^[\p{L}\p{N}\p{M}]/u.test(rest)) return text;
    return rest.replace(/^[\s\-–:：·]+/, '') || text;
  };
  if (base.length <= text.length && normalizeText(text.slice(0, base.length)) === base) {
    return stripAt(base.length);
  }
  for (let end = 1; end <= text.length; end += 1) {
    if (normalizeText(text.slice(0, end)) !== base) continue;
    return stripAt(end);
  }
  return text;
}

export function withoutPrefix(text, name, needsSeparator) {
  return withoutPrefixBase(text, baseName(name), needsSeparator);
}

export function seasonLabel(season, show) {
  const label = season.replace(/\s*\[[^\]]*\]/g, '').trim();
  return withoutPrefix(label, show, false).replace(/\s+-\s+(?:Remux|WEB-?Rip)$/i, '') || season;
}

export function describeEpisode(entry, show = '', showBase = baseName(show)) {
  const found = EPISODE_RE.exec(entry.raw);
  const several = found && EPISODE_RE.test(entry.raw.slice(found.index + found[0].length));
  const number = found && !several ? Number(found[2]) : null;
  const bare = number === null ? entry.title : entry.title.replace(EPISODE_RE, ' - ').replace(/\s+/g, ' ').trim();
  const title = withoutPrefixBase(bare, showBase, true)
    .replace(/(?:\s*-\s*){2,}/g, ' - ')
    .replace(/^[\s\-–.,:·]+|[\s\-–]+$/g, '')
    .replace(/^\(([^()]*)\)$/, '$1');
  const code = number === null ? '' : `S${Number(found[1])} E${number}`;
  if (/^\d{1,4}$/.test(title)) {
    return { code, number, title: number === null ? `Episode ${Number(title)}` : `Episode ${number}, part ${Number(title)}` };
  }
  const named = title && normalizeText(title) !== showBase;
  return { code, number, title: named || number === null ? title || entry.title : `Episode ${number}` };
}

export function describeEpisodes(show) {
  const labels = new Map(show.seasons.map(({ name, label }) => [name, name ? label : '']));
  const shortLabel = (season) => labels.get(season).replace(/^(?:S|Season )\d+(?:\s+-\s+|$)/i, '');
  const showBase = baseName(show.name);
  const rows = show.entries.map((entry) => ({ entry, ...describeEpisode(entry, show.name, showBase) }));
  const uses = new Map();
  for (const { title } of rows) uses.set(title, (uses.get(title) || 0) + 1);
  return rows.map(({ entry, code, number, title }) => {
    const season = show.seasonOf.get(entry.id);
    return {
      entry,
      season,
      code,
      number,
      title: number !== null && uses.get(title) > 2 ? `Episode ${number}` : title,
      detail: [code, show.seasons.length > 1 && (code ? shortLabel(season) : labels.get(season))].filter(Boolean).join(' · '),
    };
  });
}

function seasonOf(entry, folder) {
  if (folder) return folder;
  const number = EPISODE_RE.exec(entry.raw)?.[1] || SEASON_RE.exec(entry.raw)?.[1];
  return number ? `Season ${Number(number)}` : '';
}

function makeSeries(name, rows) {
  const sorted = [...rows].sort((a, b) => compareNatural(a.season, b.season) || compareNatural(a.entry.raw, b.entry.raw));
  const counts = new Map();
  for (const { season } of sorted) counts.set(season, (counts.get(season) || 0) + 1);
  const entries = sorted.map((row) => row.entry);
  const seasons = [...counts]
    .sort(([a], [b]) => (a === '') - (b === '') || compareNatural(a, b))
    .map(([season, count]) => ({ name: season, label: season ? seasonLabel(season, name) : 'Other episodes', count }));
  return {
    name,
    totalCount: entries.length,
    playableEntries: entries.filter((entry) => entry.member),
    seasons,
    seasonOf: new Map(sorted.map((row) => [row.entry.id, row.season])),
    thumbIds: pickThumbIds(entries),
    entries,
    text: normalizeText([name, ...counts.keys()].join(' ')),
  };
}

function collect(entries, keyOf) {
  const groups = new Map();
  for (const entry of entries) {
    const { name, season } = keyOf(entry);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push({ entry, season });
  }
  return [...groups].map(([name, rows]) => makeSeries(name, rows));
}

export function groupShows(entries) {
  return collect(entries.filter((entry) => entry.kind === 'TV'), (entry) => {
    const [name = 'More TV', ...rest] = groupPath(entry.group);
    return { name, season: seasonOf(entry, rest.join(' / ')) };
  });
}

export function groupOther(entries) {
  const others = entries.filter((entry) => entry.kind === 'Other');
  const nested = others.filter((entry) => groupPath(entry.group).length > 1);
  return {
    folders: collect(nested, (entry) => ({ name: groupPath(entry.group).slice(1).join(' / '), season: '' })),
    loose: others.filter((entry) => !nested.includes(entry)),
  };
}

export function sortShows(shows, sort, watchedAt = () => 0) {
  const byName = (a, b) => compareNatural(a.name, b.name);
  const byCount = (a, b) => b.totalCount - a.totalCount || byName(a, b);
  const byReady = (a, b) => (b.playableEntries.length > 0) - (a.playableEntries.length > 0) || byCount(a, b);
  const compare = {
    title: byName,
    largest: byCount,
    watched: (a, b) => watchedAt(b) - watchedAt(a) || byReady(a, b),
  }[sort] || byReady;
  return [...shows].sort(compare);
}

const wordsIn = (text) => (normalizeText(text).match(/[\p{L}\p{N}]{3,}/gu) || []).filter((word) => word !== 'the' && word !== 'and');

function folderTitle(entry, path) {
  const known = new Set(wordsIn(entry.title));
  const folder = [...path].reverse().find((part) => wordsIn(part).some((word) => known.has(word)));
  if (!folder) return entry.title;
  return folder.replace(/\s*\[[^\]]*\]/g, '').replace(/\s+\d{3,4}p\b/gi, '').replace(/\s+-\s+(?=\()/g, ' ').replace(/[\s-]+$/, '').trim() || entry.title;
}

export function describeMovies(entries) {
  const movies = entries.filter((entry) => entry.kind === 'Movie');
  const counts = new Map();
  for (const movie of movies) {
    const [top = ''] = groupPath(movie.group);
    counts.set(top, (counts.get(top) || 0) + 1);
  }
  return movies.map((entry) => {
    const path = groupPath(entry.group);
    const [top = ''] = path;
    const shelf = SHELF_RE.test(top);
    const name = top.replace(SHELF_RE, '');
    const collection = counts.get(top) >= MIN_COLLECTION && name && !/^unsorted$/i.test(name) ? name : LOOSE_MOVIES;
    return {
      entry,
      collection,
      title: collection !== LOOSE_MOVIES || shelf ? withoutPrefix(entry.title, collection, true) : folderTitle(entry, path),
    };
  });
}

export const hasThumb = (entry) => !NO_THUMB_RE.test(entry.raw);
