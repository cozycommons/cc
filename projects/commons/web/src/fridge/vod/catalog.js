import { compareNatural, formatBytes } from '../fridgeContent.js';
import {
  LOOSE_MOVIES,
  describeEpisodes,
  describeMovies,
  driveUrl,
  groupOther,
  groupShows,
  hasThumb,
  pickThumbIds,
  sortShows,
  withoutPrefix,
} from './screening.js';
import { cleanText, isSafeMemberPath } from './vodManifest.js';
import { normalizeText, videosOf } from './vodSearch.js';

export const CATALOG_PATH = 'catalog.json';
export const ARTWORK_LABEL = 'fridge-artwork';

const MAX_TITLES = 5000;
const MAX_SYNOPSIS = 1000;
const MAX_GENRES = 8;
const SLUG_RE = /^[\w-]{1,100}$/;
const POSTER_RE = /\.(?:jpe?g|png|webp|avif)$/i;
const MIN_GROUP_MATCHES = 4;
const GROUP_AGREEMENT = 0.8;
const GENRE_WORDS = {
  'Studio Ghibli': 'hayao miyazaki 宮崎駿 宫崎骏 吉卜力',
  'Pixar & Disney': '迪士尼',
  'Hong Kong': 'hk 香港',
};

export const isArtworkPack = (members) => Boolean(members?.some((member) => member.path === CATALOG_PATH))
  && videosOf(members).length === 0;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const spaced = (value) => String(value).replace(/\s+/g, ' ').trim();
const count = (total, unit) => `${total.toLocaleString()} ${unit}${total === 1 ? '' : 's'}`;

function parseTitle(raw) {
  if (!isObject(raw)) return null;
  const title = cleanText(raw.title);
  if (!title) return null;
  return {
    slug: typeof raw.slug === 'string' && SLUG_RE.test(raw.slug) ? raw.slug : null,
    title,
    altTitle: cleanText(raw.alt_title),
    subtitle: cleanText(raw.subtitle),
    year: Number.isInteger(raw.year) && raw.year > 1880 && raw.year < 2101 ? raw.year : null,
    rail: cleanText(raw.rail),
    kind: cleanText(raw.kind),
    genres: (Array.isArray(raw.genres) ? raw.genres : []).slice(0, MAX_GENRES).map((genre) => cleanText(genre)).filter(Boolean),
    posterPath: isSafeMemberPath(raw.poster) && POSTER_RE.test(raw.poster) ? raw.poster : null,
    wide: raw.aspect === 'wide',
    synopsis: cleanText(raw.synopsis, MAX_SYNOPSIS),
  };
}

const parseByName = (raw) => new Map(
  Object.entries(isObject(raw) ? raw : {}).slice(0, MAX_TITLES)
    .map(([name, value]) => [spaced(name), parseTitle(value)])
    .filter(([, value]) => value),
);

export function parseCatalog(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(raw) || raw.version !== 1) return null;
  const rails = new Map();
  for (const rail of Array.isArray(raw.rails) ? raw.rails : []) {
    const id = cleanText(rail?.id);
    const title = cleanText(rail?.title);
    if (id && title && !rails.has(id)) rails.set(id, { id, title });
  }
  return {
    rails: [...rails.values()],
    libraries: parseByName(raw.libraries),
    shows: parseByName(raw.shows),
    movies: (Array.isArray(raw.movies) ? raw.movies : []).slice(0, MAX_TITLES).flatMap((row) => {
      const title = parseTitle(row);
      const driveIds = (Array.isArray(row?.drive_ids) ? row.drive_ids : []).filter(driveUrl);
      return title && driveIds.length > 0 ? [{ ...title, driveIds }] : [];
    }),
  };
}

export const posterPaths = (artwork) => [...new Set(
  [...artwork.libraries.values(), ...artwork.movies, ...artwork.shows.values()].map((title) => title.posterPath).filter(Boolean),
)];

const LANGUAGES = [['Cantonese', /cantonese|[粤粵][语語]/i], ['Mandarin', /mandarin|[国國][语語]/i], ['English', /english/i], ['Thai', /\bthai\b/i]];
const CANTONESE_RE = /粤|粵|[Cc]anto|CANTO|(?<![A-Za-z])CAN(?![A-Za-z])|(?<=\d{3}p?[ .](?:.*[ .])?)can(?=[ .])/;
const MULTI_AUDIO_RE = /multi[ .-]?(?:audio|lang|\d)|(?:DTS(?:-HD)?|FLAC|AC3|AAC)\s?\((?:[^(),]*,){2,}/i;

function audioLabel(raw) {
  const cantonese = CANTONESE_RE.test(raw);
  const counted = (/quad[ .-]?audio|4[ .]?audio|[四4]\s?[语語]/i.test(raw) && 'Quad-Audio')
    || (/tri(?:ple)?[ .-]?audio|3[ .]?audio|[三3]\s?(?:[语語]|音[轨軌])/i.test(raw) && 'Triple-Audio')
    || (/dual[ .-]?audio/i.test(raw) && 'Dual-Audio')
    || (MULTI_AUDIO_RE.test(raw) && 'Multi-Audio');
  if (counted) return cantonese ? `${counted} with Cantonese` : counted;
  if (/[国國]粤英|[国國]粵英/.test(raw)) return 'Triple-Audio with Cantonese';
  if (/[国國][粤粵]|[粤粵][国國]/.test(raw)) return 'Cantonese & Mandarin';
  const named = LANGUAGES.filter(([, pattern]) => pattern.test(raw)).map(([name]) => name);
  if (named.length > 2) return named.includes('Cantonese') ? 'Multi-Audio with Cantonese' : 'Multi-Audio';
  if (named.length === 2) return named.join(' & ');
  if (cantonese) return 'Cantonese';
  if (/(?<![a-z])CHINESE(?![a-z])/.test(raw)) return 'Chinese';
  return named[0] === 'Mandarin' ? 'Mandarin' : '';
}

function pictureLabel(raw) {
  const resolution = (/2160p|(?<![a-z\d])4k(?![a-z]|\s*remaster)/i.test(raw) && '4K')
    || (/1080[pi]|\d{4}\s?\D\s?1080|1920\D10\d\d/i.test(raw) && '1080p')
    || (/720p/i.test(raw) && '720p')
    || (/480p/i.test(raw) && '480p');
  const source = (/remux/i.test(raw) && 'Remux')
    || (/blu-?ray|bdrip|bdx26|蓝光|藍光|(?<![a-z])BD(?![a-z])/i.test(raw) && 'BluRay')
    || (/(?<![a-z])web(?:-?dl|-?rip)?(?![a-z])/i.test(raw) && 'WEB')
    || (/dvd/i.test(raw) && 'DVD');
  return [resolution, source].filter(Boolean).join(' ');
}

const releaseYear = (raw) => Number(/(?<!\d)((?:19[3-9]|20[0-4])\d)(?![\dpP×xX]|\s?港)/.exec(raw)?.[1]) || null;

export function editionLabel(raw, year = null) {
  const own = releaseYear(raw);
  const parts = [
    own && year && Math.abs(own - year) > 1 && `${own} release`,
    pictureLabel(raw),
    audioLabel(raw),
    /extended/i.test(raw) && 'Extended',
    /remaster/i.test(raw) && 'Remastered',
    /(?<![a-z])(?:HDR(?:10)?|DV)(?![a-z])/i.test(raw) && 'HDR',
    /(?<![a-z\d])3D(?![a-z\d])/i.test(raw) && '3D',
  ].filter(Boolean);
  if (parts.length > 0) return parts.join(' · ');
  const extension = /\.([a-z\d]{2,5})$/i.exec(raw)?.[1];
  return extension ? `${extension.toUpperCase()} file` : 'Video file';
}

function makeEditions(rows, year) {
  const seen = new Map();
  return [...rows]
    .sort((a, b) => Boolean(b.entry.member) - Boolean(a.entry.member))
    .map(({ item, entry }) => {
      const base = entry.member ? editionLabel(entry.raw, year).replace(/^.*\bfile$/, '') : editionLabel(entry.raw, year);
      const uses = (seen.get(base) || 0) + 1;
      seen.set(base, uses);
      return {
        key: entry.id,
        item,
        entry,
        label: [base, uses > 1 && `Copy ${uses}`].filter(Boolean).join(' · '),
        size: entry.member ? formatBytes(entry.member.size) : '',
      };
    });
}

function searchable(title, extra = []) {
  const { genres = [] } = title;
  return {
    ...title,
    normTitle: normalizeText(title.title),
    normAltTitle: normalizeText(title.altTitle),
    text: normalizeText([
      title.title, title.altTitle, title.year, ...genres, ...genres.map((genre) => GENRE_WORDS[genre]),
      title.type === 'movie' ? 'movie film' : 'tv show series', ...extra,
    ].filter(Boolean).join(' ')),
    compact: normalizeText([title.title, ...extra].join('|')).replace(/\s+/g, ''),
  };
}

const BLANK = { altTitle: null, subtitle: null, year: null, rail: null, kind: null, genres: [], posterPath: null, wide: false, synopsis: null };

function makeMovie(details, rows) {
  const first = rows.find(({ entry }) => entry.member) || null;
  return searchable({
    ...BLANK,
    ...details,
    type: 'movie',
    playable: first,
    editions: makeEditions(rows, details.year),
    thumbIds: pickThumbIds(rows.map(({ entry }) => entry).filter(hasThumb)),
  }, rows.map(({ entry }) => entry.title));
}

const FILM_NUMBER_RE = /\s*\S*(?:剧场版|劇場版)\s?(\d+)\s*/;

function leftoverName(title) {
  const film = Number(FILM_NUMBER_RE.exec(title)?.[1]) || null;
  if (film === null) return { name: title, film };
  return { name: title.replace(FILM_NUMBER_RE, ' ').replace(/^[^:：]{2,8}[:：]\s*/, '').trim() || title, film };
}

const topGroup = (entry) => spaced(entry.group.split('/')[0]);

function railsByGroup(movies) {
  const votes = new Map();
  for (const { rail, editions } of movies) {
    for (const { entry } of editions) {
      const group = topGroup(entry);
      if (!rail || entry.kind !== 'Movie' || /unsorted/i.test(group)) continue;
      if (!votes.has(group)) votes.set(group, []);
      votes.get(group).push(rail);
    }
  }
  const agreed = new Map();
  for (const [group, rails] of votes) {
    const [winner] = [...new Set(rails)].map((rail) => [rail, rails.filter((own) => own === rail).length]).sort((a, b) => b[1] - a[1]);
    if (rails.length >= MIN_GROUP_MATCHES && winner[1] / rails.length >= GROUP_AGREEMENT) agreed.set(group, winner[0]);
  }
  return agreed;
}

function leftoverMovies(screenings, used, groupRails) {
  const merged = new Map();
  for (const { item, entries } of screenings) {
    for (const { entry, title, collection } of describeMovies(entries)) {
      if (used.has(entry.id)) continue;
      const { name, film } = leftoverName(title);
      const key = `${collection}/${normalizeText(name)}`;
      if (!merged.has(key)) merged.set(key, { name, film, collection, rail: groupRails.get(topGroup(entry)) || null, rows: [] });
      merged.get(key).rows.push({ item, entry });
    }
  }
  return [...merged.values()]
    .sort((a, b) => (a.film ?? Infinity) - (b.film ?? Infinity) || 0)
    .map(({ name, film, collection, rail, rows }) => makeMovie({
      slug: `drive-${rows[0].entry.id}`,
      title: name,
      rail,
      note: film ? `Film ${film}` : collection === LOOSE_MOVIES ? '' : collection,
    }, rows));
}

function makeShow(series, item, details, unit = 'episode') {
  const playable = series.playableEntries[0];
  return searchable({
    ...BLANK,
    slug: `${unit === 'episode' ? 'show' : 'folder'}-${encodeURIComponent(series.name)}`,
    title: series.name,
    ...Object.fromEntries(Object.entries(details || {}).filter(([, value]) => value)),
    type: 'show',
    unit,
    item,
    series,
    playable: playable ? { item, entry: playable } : null,
    thumbIds: series.thumbIds,
    seasonCount: series.seasons.filter(({ label }) => /^(?:S|Season )\d/i.test(label)).length,
    episodeCount: series.totalCount,
  }, [series.name]);
}

export function buildCatalog({ screenings, artwork = null, libraries = [] }) {
  const rowsById = new Map();
  for (const { item, entries } of screenings) {
    for (const entry of entries) if (!rowsById.has(entry.id)) rowsById.set(entry.id, { item, entry });
  }

  const used = new Set();
  const known = (artwork?.movies || []).flatMap(({ driveIds, ...details }) => {
    const rows = driveIds.filter((id) => rowsById.has(id) && !used.has(id)).map((id) => rowsById.get(id));
    for (const { entry } of rows) used.add(entry.id);
    return rows.length > 0 ? [makeMovie({ ...details, slug: details.slug || `drive-${rows[0].entry.id}` }, rows)] : [];
  });
  const movies = [...known, ...leftoverMovies(screenings, used, railsByGroup(known))];

  const order = new Map([...(artwork?.shows.keys() || [])].map((name, index) => [name, index]));
  const series = screenings.flatMap(({ item, entries }) => sortShows(groupShows(entries), 'recent').map((group) => ({ item, group })));
  const shows = series
    .map(({ item, group }) => ({ at: order.get(group.name) ?? Infinity, show: makeShow(group, item, artwork?.shows.get(group.name)) }))
    .sort((a, b) => (a.at === b.at ? 0 : a.at - b.at))
    .map(({ show }) => show);

  const libraryShows = libraries.map(({ item, details, episodeCount }) => searchable({
    ...BLANK,
    ...details,
    slug: `library-${item.library_id}`,
    type: 'library',
    item,
    playable: { item, entry: null },
    thumbIds: [],
    seasonCount: 0,
    episodeCount,
  }, [item.label]));

  const others = screenings.map(({ item, entries }) => ({ item, ...groupOther(entries.filter((entry) => !used.has(entry.id))) }));
  const folders = others.flatMap(({ item, folders: groups }) => groups.map((group) => makeShow(group, item, null, 'title')));
  const loose = others.flatMap(({ item, loose: entries }) => entries.map((entry) => ({ item, entry })));

  const titles = [...libraryShows, ...shows, ...movies];
  const rails = (artwork?.rails || [])
    .map((rail) => ({ ...rail, titles: titles.filter((title) => title.rail === rail.id) }))
    .filter((rail) => rail.titles.length > 0);
  const placed = new Set(rails.flatMap((rail) => rail.titles));
  const rest = titles.filter((title) => !placed.has(title));
  if (rails.length > 0) {
    if (rest.length > 0) rails.push({ id: 'more', title: 'More from Your Drive', titles: rest });
  } else {
    const plain = [
      { id: 'shows', title: 'Shows', titles: rest.filter((title) => title.type !== 'movie') },
      { id: 'movies', title: 'Movies', titles: rest.filter((title) => title.type === 'movie') },
    ];
    rails.push(...plain.filter((rail) => rail.titles.length > 0));
  }

  const everything = [...titles, ...folders];
  const byEntry = new Map();
  for (const title of everything) {
    for (const entry of title.type === 'movie' ? title.editions.map((edition) => edition.entry) : title.series?.entries || []) byEntry.set(entry.id, title);
  }
  return {
    movies,
    shows: [...libraryShows, ...shows],
    folders,
    loose,
    rails,
    bySlug: new Map(everything.map((title) => [title.slug, title])),
    playables: screenings.flatMap(({ item, entries }) => entries
      .filter((entry) => entry.member)
      .map((entry) => describePlayable(item, entry, byEntry.get(entry.id)))),
  };
}

function describePlayable(item, entry, title) {
  const base = { item, entry, path: entry.member.path, title };
  if (!title) return { ...base, name: entry.title, detail: '' };
  if (title.type === 'movie') return { ...base, name: title.title, detail: titleMeta(title) };
  const row = episodeRows(title.series, title.title).rows.find((candidate) => candidate.entry === entry);
  const own = normalizeText(row.title) === normalizeText(title.title) || normalizeText(row.title).startsWith(normalizeText(`${title.title} `));
  return {
    ...base,
    name: own ? row.title : `${title.title} · ${row.title}`,
    detail: [row.code, title.genres[0]].filter(Boolean).join(' · '),
  };
}

export function titleMeta(title) {
  if (title.type === 'movie') return [title.year, title.genres[0] || title.note].filter(Boolean).join(' · ') || 'Movie';
  if (title.type === 'library') return title.episodeCount ? count(title.episodeCount, 'ep') : String(title.year || 'Series');
  if (title.unit === 'title') return count(title.episodeCount, 'title');
  return [title.seasonCount > 1 && count(title.seasonCount, 'season'), count(title.episodeCount, 'ep')].filter(Boolean).join(' · ');
}

export function seasonName(label) {
  const range = /^0*(\d+) to 0*(\d+)$/.exec(label);
  if (range) return `Episodes ${range[1]}–${range[2]}`;
  if (/^0*\d+\+$/.test(label)) return `Episodes ${label.replace(/^0+/, '')}`;
  const season = /^(?:S|Season )0*(\d+)(?:\s*[-–:]\s*(.+))?$/i.exec(label);
  if (!season) return label;
  return [`Season ${season[1]}`, season[2]?.replace(/\s*\([^)]*\)/g, '').replace(/^.*第.{1,3}季$/, '').trim()].filter(Boolean).join(' · ');
}

const LOOSE_EPISODE_RE = /^(.*?)\s*\bEP\.?\s?0*(\d{1,4})$/i;
const episodeRowsCache = new WeakMap();

export function episodeRows(series, shownAs = series.name) {
  let byShownAs = episodeRowsCache.get(series);
  if (!byShownAs) {
    byShownAs = new Map();
    episodeRowsCache.set(series, byShownAs);
  }
  const cached = byShownAs.get(shownAs);
  if (cached) return cached;

  const show = normalizeText(series.name.replace(/\s*\([^)]*\)/g, '')).trim();
  const sameName = shownAs === series.name;
  const rows = describeEpisodes(series).map((found) => {
    const row = sameName ? { ...found } : { ...found, title: withoutPrefix(found.title, shownAs, true) };
    if (row.number !== null) return row;
    const [, lead, number] = LOOSE_EPISODE_RE.exec(row.title) || [];
    if (!number) return row;
    return { ...row, number: Number(number), title: !lead || normalizeText(lead) === show ? `Episode ${Number(number)}` : row.title };
  });
  const first = series.seasons.find(({ name }) => name);
  for (const row of first ? rows.filter(({ entry, number, season }) => entry.member && number === null && !season) : []) {
    const number = Number(/(?:^|[-_ ])0*(\d{1,3})\.mp4$/i.exec(row.entry.member.path)?.[1]);
    if (!number || rows.some((other) => other.season === first.name && other.number === number)) continue;
    rows.splice(rows.indexOf(row), 1);
    const seasonNumber = /(\d+)/.exec(first.name)?.[1];
    const next = rows.findIndex((other) => other.season === first.name && other.number > number);
    rows.splice(next < 0 ? rows.length : next, 0, {
      ...row,
      number,
      season: first.name,
      code: seasonNumber ? `S${Number(seasonNumber)} E${number}` : '',
      title: normalizeText(row.title) === show ? `Episode ${number}` : row.title,
    });
  }
  const result = {
    rows,
    seasons: series.seasons
      .map(({ name, label }) => ({ name, label: seasonName(label), count: rows.filter((row) => row.season === name).length }))
      .filter((season) => season.count > 0),
  };
  byShownAs.set(shownAs, result);
  return result;
}

const has = (...genres) => (title) => genres.some((genre) => title.genres.includes(genre));

export const GENRE_FILTERS = [
  { id: 'fridge', label: 'Play in Fridge', test: (title) => Boolean(title.playable) },
  { id: 'ghibli', label: 'Studio Ghibli', test: has('Studio Ghibli') },
  { id: 'disney', label: 'Pixar & Disney', test: has('Pixar & Disney') },
  { id: 'potter', label: 'Harry Potter', test: (title) => title.text.includes('harry potter') },
  { id: 'anime', label: 'Anime', test: has('Anime') },
  { id: 'action', label: 'Hong Kong & Action', test: has('Hong Kong', 'Action') },
  { id: 'family', label: 'Kids & Family', test: has('Kids & Family', 'Family') },
  { id: 'doraemon', label: 'Doraemon', test: (title) => /doraemon|哆啦a[夢梦]/.test(title.text) },
];

export const TITLE_SORTS = {
  featured: 'Featured',
  newest: 'Newest',
  oldest: 'Oldest',
  title: 'A–Z',
  episodes: 'Most episodes',
};

export function sortTitles(titles, sort) {
  if (sort === 'newest') return [...titles].sort((a, b) => (b.year || 0) - (a.year || 0));
  if (sort === 'oldest') {
    return [...titles].sort((a, b) => (a.year || Infinity) - (b.year || Infinity) || compareNatural(a.title, b.title));
  }
  if (sort === 'title') return [...titles].sort((a, b) => compareNatural(a.title, b.title));
  if (sort === 'episodes') {
    return [...titles].sort((a, b) => (b.episodeCount || 0) - (a.episodeCount || 0) || compareNatural(a.title, b.title));
  }
  return titles;
}

export function searchTitles(titles, words) {
  if (words.length === 0) return [];
  const phrase = words.join(' ');
  const joined = words.join('');
  const rank = (title) => {
    const own = title.normTitle ?? normalizeText(title.title);
    if (own === phrase) return 0;
    if (own.startsWith(phrase)) return 1;
    if (words.every((word) => own.includes(word))) return 2;
    const alt = title.normAltTitle ?? normalizeText(title.altTitle);
    return alt.includes(phrase) ? 3 : 4;
  };
  return titles
    .filter((title) => words.every((word) => title.text.includes(word)) || title.compact.includes(joined))
    .map((title) => [rank(title), title])
    .sort((a, b) => a[0] - b[0])
    .map(([, title]) => title);
}

export function episodeIndex(shows) {
  return shows.filter((show) => show.series).flatMap((show) => {
    const showContext = normalizeText(`${show.title} ${show.series.name}`).replace(/[^\p{L}\p{N}]+/gu, ' ');
    return episodeRows(show.series, show.title).rows.map((row) => {
      const rowMeta = row.code || row.detail
        ? ` ${normalizeText(`${row.code} ${row.detail}`).replace(/[^\p{L}\p{N}]+/gu, ' ')}`
        : '';
      return {
        key: row.entry.id,
        kind: 'episode',
        item: show.item,
        entry: row.entry,
        path: row.entry.member?.path || null,
        time: null,
        href: row.entry.member ? null : driveUrl(row.entry.id),
        title: row.title,
        detail: [show.title, row.code || row.detail].filter(Boolean).join(' · '),
        own: normalizeText(row.title),
        context: ` ${showContext}${rowMeta}`,
      };
    });
  });
}
