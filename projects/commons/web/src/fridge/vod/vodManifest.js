import { compareNatural, mediaKind, memberUrl } from '../fridgeContent.js';

export const MAX_TEXT_LEN = 200;
export const MAX_TAGS = 12;
export const MAX_TAG_LEN = 32;
export const MAX_VIDEOS = 500;
export const MAX_CHAPTERS = 500;
export const MAX_SUBTITLES = 16;
export const MAX_DURATION_S = 172800;

const DUMMY_BASE = 'https://check.invalid/fridge/c/aaaaaaaa/';
// oxlint-disable-next-line no-control-regex
const STRIP_CHARS_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
const RECORDED_AT_RE = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;
const LANG_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;
const VTT_CUE_RE = /^(?:(\d{1,2}):)?(\d{2}):(\d{2})(?:\.(\d{1,3}))?\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})(?:\.(\d{1,3}))?/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function stripTags(value) {
  let out = String(value);
  let prev;
  do {
    prev = out;
    out = out.replace(/<[^>]*>/g, '');
  } while (out !== prev);
  return out.replace(/[<>]/g, '');
}

export function cleanText(value, maxLen = MAX_TEXT_LEN) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(STRIP_CHARS_RE, '').trim();
  if (!cleaned || cleaned.length > maxLen) return null;
  return cleaned;
}

export function validRecordedAt(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim();
  const match = RECORDED_AT_RE.exec(cleaned);
  if (!match) return null;
  const year = Number(match[1]);
  if (year < 1900 || year > 2100) return null;
  if (match[2] === undefined) return cleaned;
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  if (match[3] === undefined) return cleaned;
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return cleaned;
}

export function validDuration(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_DURATION_S ? value : null;
}

export function isSafeMemberPath(path) {
  return typeof path === 'string' && path.length > 0 && memberUrl(DUMMY_BASE, path) !== null;
}

function own(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

export function validateChapters(raw, maxDuration = null) {
  if (!Array.isArray(raw) || raw.length > MAX_CHAPTERS) return [];
  const entries = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const time = own(item, 'time');
    if (typeof time !== 'number' || !Number.isFinite(time) || time < 0) continue;
    if (maxDuration !== null && time >= maxDuration) continue;
    const title = cleanText(own(item, 'title'), MAX_TEXT_LEN);
    if (!title) continue;
    const artist = cleanText(own(item, 'artist'), MAX_TEXT_LEN);
    entries.push(artist ? { time, title, artist } : { time, title });
  }
  entries.sort((a, b) => a.time - b.time);
  const deduped = [];
  const seen = new Set();
  for (const chapter of entries) {
    if (seen.has(chapter.time)) continue;
    seen.add(chapter.time);
    deduped.push(chapter);
  }
  return deduped;
}

export function validateSubtitles(raw, memberMap) {
  if (!Array.isArray(raw) || !(memberMap instanceof Map)) return [];
  const entries = [];
  const seen = new Set();
  for (const item of raw) {
    if (entries.length >= MAX_SUBTITLES) break;
    if (!isPlainObject(item)) continue;
    const path = own(item, 'path');
    if (!isSafeMemberPath(path) || !path.toLowerCase().endsWith('.vtt') || seen.has(path)) continue;
    if (!memberMap.has(path)) continue;
    seen.add(path);
    const entry = { path };
    const label = cleanText(own(item, 'label'), MAX_TEXT_LEN);
    if (label) entry.label = label;
    const rawLang = cleanText(own(item, 'lang'), 16);
    if (rawLang && LANG_RE.test(rawLang)) entry.lang = rawLang.toLowerCase();
    if (own(item, 'default') === true) entry.default = true;
    entries.push(entry);
  }
  return entries;
}

function validPoster(value, memberMap) {
  if (!isSafeMemberPath(value)) return null;
  const member = memberMap.get(value);
  if (!member || mediaKind(member.content_type) !== 'image') return null;
  return value;
}

export function parseVodManifest(text, members = []) {
  if (typeof text !== 'string' || !text.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || own(parsed, 'version') !== 1) return null;
  const title = cleanText(own(parsed, 'title'), MAX_TEXT_LEN);
  if (!title) return null;

  const memberMap = new Map();
  const videoMembers = [];
  for (const member of members) {
    if (!member || !isSafeMemberPath(member.path)) continue;
    memberMap.set(member.path, member);
    if (mediaKind(member.content_type) === 'video') videoMembers.push(member);
  }

  const duration_s = validDuration(own(parsed, 'duration_s'));
  const subtitle = cleanText(own(parsed, 'subtitle'), MAX_TEXT_LEN);
  const event = cleanText(own(parsed, 'event'), MAX_TEXT_LEN);
  const venue = cleanText(own(parsed, 'venue'), MAX_TEXT_LEN);
  const recorded_at = validRecordedAt(own(parsed, 'recorded_at'));
  const poster = validPoster(own(parsed, 'poster'), memberMap);

  const rawTags = own(parsed, 'tags');
  const tags = [];
  if (Array.isArray(rawTags) && rawTags.length <= MAX_TAGS) {
    for (const rawTag of rawTags) {
      const cleaned = cleanText(rawTag, MAX_TAG_LEN);
      if (cleaned) tags.push(cleaned);
    }
  }

  const rawVideos = own(parsed, 'videos');
  const videos = [];
  const seenVideos = new Set();
  if (Array.isArray(rawVideos) && rawVideos.length <= MAX_VIDEOS) {
    for (const entry of rawVideos) {
      if (!isPlainObject(entry)) continue;
      const path = own(entry, 'path');
      if (!isSafeMemberPath(path) || seenVideos.has(path)) continue;
      const member = memberMap.get(path);
      if (!member || mediaKind(member.content_type) !== 'video') continue;
      seenVideos.add(path);
      const entryDuration = validDuration(own(entry, 'duration_s'));
      const entryTitle = cleanText(own(entry, 'title'), MAX_TEXT_LEN);
      const entryPoster = validPoster(own(entry, 'poster'), memberMap);
      const entryChapters = validateChapters(own(entry, 'chapters'), entryDuration ?? duration_s);
      const entrySubtitles = validateSubtitles(own(entry, 'subtitles'), memberMap);
      const cleanEntry = { path };
      if (entryTitle) cleanEntry.title = entryTitle;
      if (entryDuration !== null) cleanEntry.duration_s = entryDuration;
      if (entryPoster) cleanEntry.poster = entryPoster;
      if (entryChapters.length > 0) cleanEntry.chapters = entryChapters;
      if (entrySubtitles.length > 0) cleanEntry.subtitles = entrySubtitles;
      videos.push(cleanEntry);
    }
  }

  const chapters = videoMembers.length === 1
    ? validateChapters(own(parsed, 'chapters'), duration_s)
    : [];
  const subtitles = videoMembers.length === 1
    ? validateSubtitles(own(parsed, 'subtitles'), memberMap)
    : [];

  const result = {
    version: 1,
    title,
    subtitle,
    event,
    venue,
    recorded_at,
    duration_s,
    poster,
    tags,
    chapters,
    videos,
  };
  if (subtitles.length > 0) result.subtitles = subtitles;
  return result;
}

export function parseVttChapters(text, maxDuration = null) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const raw = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = VTT_CUE_RE.exec(lines[i].trim());
    if (!match) continue;
    const hours = match[1] ? Number(match[1]) : 0;
    const mins = Number(match[2]);
    const secs = Number(match[3]);
    const millis = match[4] ? Number(match[4].padEnd(3, '0')) : 0;
    const time = hours * 3600 + mins * 60 + secs + millis / 1000;
    let cueTitle = null;
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = lines[j].trim();
      if (!candidate) { i = j; break; }
      if (!cueTitle) {
        const stripped = stripTags(candidate);
        cueTitle = cleanText(stripped, MAX_TEXT_LEN);
      }
      if (j === lines.length - 1) i = j;
    }
    if (cueTitle) raw.push({ time: Math.floor(time), title: cueTitle });
  }
  return validateChapters(raw, maxDuration);
}

function stemOf(path) {
  return String(path || '').replace(/\.[^/.]+$/, '');
}

const IMAGE_EXTS = ['webp', 'jpg', 'jpeg', 'png'];

export function resolvePosterPath(members = [], manifest = null, videoPath = null) {
  const memberMap = new Map();
  for (const member of members) {
    if (member && isSafeMemberPath(member.path) && mediaKind(member.content_type) === 'image') {
      memberMap.set(member.path, member);
    }
  }
  if (memberMap.size === 0) return null;
  if (videoPath && manifest?.videos) {
    const videoEntry = manifest.videos.find((v) => v.path === videoPath);
    if (videoEntry?.poster && memberMap.has(videoEntry.poster)) return videoEntry.poster;
  }
  if (manifest?.poster && memberMap.has(manifest.poster)) return manifest.poster;
  if (videoPath) {
    const stem = stemOf(videoPath);
    for (const ext of ['webp', 'jpg', 'jpeg', 'png']) {
      const candidate = `${stem}.${ext}`;
      if (memberMap.has(candidate)) return candidate;
    }
  }
  for (const name of ['poster', 'cover']) {
    for (const ext of IMAGE_EXTS) {
      const candidate = `${name}.${ext}`;
      if (memberMap.has(candidate)) return candidate;
    }
  }
  return null;
}

export function resolveVttPath(members = [], videoPath = null, videoCount = 0) {
  const paths = new Set(members.filter((m) => m && isSafeMemberPath(m.path)).map((m) => m.path));
  if (videoPath) {
    const stemCandidate = `${stemOf(videoPath)}.chapters.vtt`;
    if (paths.has(stemCandidate)) return stemCandidate;
  }
  if (videoCount === 1 && paths.has('chapters.vtt')) return 'chapters.vtt';
  return null;
}

export function resolveVideoOrder(videoMembers = [], manifest = null) {
  const byPath = new Map(videoMembers.map((member) => [member.path, member]));
  const ordered = [];
  const used = new Set();
  if (manifest?.videos?.length) {
    for (const entry of manifest.videos) {
      const found = byPath.get(entry.path);
      if (found && !used.has(found.path)) {
        used.add(found.path);
        ordered.push(found);
      }
    }
  }
  const rest = videoMembers.filter((member) => !used.has(member.path));
  rest.sort((a, b) => compareNatural(a.path, b.path));
  return [...ordered, ...rest];
}

export function resolveChaptersForVideo(manifest, videoPath, vttChapters = []) {
  if (manifest?.videos?.length) {
    const entry = manifest.videos.find((v) => v.path === videoPath);
    if (entry?.chapters?.length) return entry.chapters;
  }
  if (manifest?.chapters?.length) return manifest.chapters;
  return Array.isArray(vttChapters) ? vttChapters : [];
}

export function hasNonVideoContent(members = [], manifest = null) {
  const posters = new Set();
  const topPoster = resolvePosterPath(members, manifest, null);
  if (topPoster) posters.add(topPoster);
  if (manifest?.videos) {
    for (const v of manifest.videos) {
      if (v.poster) posters.add(v.poster);
    }
  }
  for (const member of members) {
    const kind = mediaKind(member.content_type);
    if (kind === 'video') continue;
    const p = member.path;
    if (p === 'vod.json' || p === 'screening.json' || p === 'catalog.json' || p.toLowerCase().endsWith('.vtt')) continue;
    if (posters.has(p) || /^(?:poster|cover)\.(?:webp|jpg|jpeg|png)$/i.test(p)) continue;
    return true;
  }
  return false;
}
