import { compareNatural } from '../fridgeContent.js';
import { MAX_SUBTITLES, cleanText, isSafeMemberPath } from './vodManifest.js';

const MAX_CUES = 10_000;
const MAX_CUE_TEXT_LEN = 1000;
const VTT_CUE_RE = /^(?:(\d{1,2}):)?(\d{2}):(\d{2})(?:[.,](\d{1,3}))?\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})(?:[.,](\d{1,3}))?/;
const CHAPTER_VTT_RE = /(?:^|\/|\.)chapters\.vtt$/i;
const LANG_TAG_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;

const LANG_LABELS = {
  en: 'English',
  'en-us': 'English (US)',
  'en-gb': 'English (UK)',
  zh: 'Chinese',
  'zh-hk': 'Chinese (Hong Kong)',
  'zh-tw': 'Chinese (Taiwan)',
  'zh-hant': 'Chinese (Traditional)',
  'zh-hans': 'Chinese (Simplified)',
  'zh-cn': 'Chinese (Simplified)',
  yue: 'Cantonese',
  ja: 'Japanese',
  jp: 'Japanese',
  ko: 'Korean',
  kr: 'Korean',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  pt: 'Portuguese',
  it: 'Italian',
  th: 'Thai',
  vi: 'Vietnamese',
};

const attachedTracks = new WeakMap();

function stemOf(path) {
  return String(path || '').replace(/\.[^/.]+$/, '');
}

function labelForLang(lang) {
  if (!lang) return '';
  const lower = lang.toLowerCase();
  return LANG_LABELS[lower] || LANG_LABELS[lower.split('-')[0]] || lang.toUpperCase();
}

function inferMetaFromPath(path, stem = '') {
  const lower = path.toLowerCase();
  const baseNoExt = path.slice(0, -4);
  let suffix = '';
  if (stem && lower.startsWith(`${stem.toLowerCase()}.`)) {
    suffix = baseNoExt.slice(stem.length + 1);
  } else {
    const file = baseNoExt.split('/').pop() || '';
    const dot = file.lastIndexOf('.');
    if (dot > 0) {
      suffix = file.slice(dot + 1);
    } else if (!/^(?:subtitles?|captions?|subs)$/i.test(file)) {
      suffix = file;
    }
  }
  const lang = suffix && LANG_TAG_RE.test(suffix) ? suffix.toLowerCase() : '';
  const label = lang ? labelForLang(lang) : (suffix ? cleanText(suffix, 64) || 'Subtitles' : 'Subtitles');
  return { lang, label };
}

export function resolveSubtitleTracks(members = [], manifest = null, videoPath = null, videoCount = 0) {
  const memberPaths = new Set(
    (Array.isArray(members) ? members : [])
      .filter((member) => member && isSafeMemberPath(member.path))
      .map((member) => member.path),
  );
  if (memberPaths.size === 0) return [];

  const tracks = [];
  const seen = new Set();
  const stem = videoPath ? stemOf(videoPath) : '';

  const pushTrack = (raw) => {
    if (tracks.length >= MAX_SUBTITLES) return;
    if (!raw?.path || !memberPaths.has(raw.path) || seen.has(raw.path)) return;
    if (!raw.path.toLowerCase().endsWith('.vtt')) return;
    seen.add(raw.path);
    const inferred = inferMetaFromPath(raw.path, stem);
    const lang = raw.lang || inferred.lang || '';
    const label = raw.label || (lang ? labelForLang(lang) : inferred.label) || 'Subtitles';
    tracks.push({
      path: raw.path,
      label,
      lang,
      default: Boolean(raw.default),
    });
  };

  if (videoPath && manifest?.videos?.length) {
    const videoEntry = manifest.videos.find((v) => v.path === videoPath);
    if (Array.isArray(videoEntry?.subtitles)) {
      for (const sub of videoEntry.subtitles) pushTrack(sub);
    }
  }
  if (Array.isArray(manifest?.subtitles) && (videoCount <= 1 || !videoPath || tracks.length === 0)) {
    for (const sub of manifest.subtitles) pushTrack(sub);
  }

  const discovered = [];
  const lowerStem = stem.toLowerCase();
  for (const path of memberPaths) {
    if (seen.has(path)) continue;
    const lower = path.toLowerCase();
    if (!lower.endsWith('.vtt') || CHAPTER_VTT_RE.test(lower)) continue;
    const matchesVideo = Boolean(
      lowerStem && (lower === `${lowerStem}.vtt` || lower.startsWith(`${lowerStem}.`)),
    );
    const matchesSingle = videoCount === 1;
    if (!matchesVideo && !matchesSingle) continue;
    discovered.push(path);
  }

  discovered.sort(compareNatural);
  for (const path of discovered) {
    const inferred = inferMetaFromPath(path, stem);
    pushTrack({ path, label: inferred.label, lang: inferred.lang, default: false });
  }

  return tracks;
}

function parseTimestamp(hoursRaw, minsRaw, secsRaw, millisRaw) {
  const hours = hoursRaw ? Number(hoursRaw) : 0;
  const mins = Number(minsRaw);
  const secs = Number(secsRaw);
  const millis = millisRaw ? Number(millisRaw.padEnd(3, '0')) : 0;
  return hours * 3600 + mins * 60 + secs + millis / 1000;
}

function decodeEntities(value) {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function cleanCueLine(line) {
  const stripped = decodeEntities(line.replace(/<[^>]*>/g, ''));
  return cleanText(stripped, MAX_CUE_TEXT_LEN);
}

export function parseVttSubtitles(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const cues = [];

  for (let i = 0; i < lines.length && cues.length < MAX_CUES; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;

    if (/^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(trimmed)) {
      while (i + 1 < lines.length && lines[i + 1].trim() !== '') i += 1;
      continue;
    }

    const match = VTT_CUE_RE.exec(trimmed);
    if (!match) continue;

    const start = parseTimestamp(match[1], match[2], match[3], match[4]);
    const end = parseTimestamp(match[5], match[6], match[7], match[8]);
    const textLines = [];

    for (let j = i + 1; j < lines.length; j += 1) {
      const rawLine = lines[j];
      if (!rawLine.trim()) {
        i = j;
        break;
      }
      const cleaned = cleanCueLine(rawLine);
      if (cleaned) textLines.push(cleaned);
      if (j === lines.length - 1) i = j;
    }

    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || textLines.length === 0) {
      continue;
    }
    const cueText = textLines.join('\n').slice(0, MAX_CUE_TEXT_LEN);
    cues.push({ start, end, text: cueText });
  }

  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  return cues;
}

function populateCues(track, cues) {
  if (!track || typeof track.addCue !== 'function' || !Array.isArray(cues) || cues.length === 0) return;
  const CueCtor = (typeof window !== 'undefined' && typeof window.VTTCue === 'function' && window.VTTCue)
    || (typeof globalThis !== 'undefined' && typeof globalThis.VTTCue === 'function' && globalThis.VTTCue)
    || null;
  for (const cue of cues) {
    try {
      if (CueCtor) {
        track.addCue(new CueCtor(cue.start, cue.end, cue.text));
      } else {
        track.addCue({ startTime: cue.start, endTime: cue.end, text: cue.text });
      }
    } catch {
      // Ignore malformed cues rejected by the browser.
    }
  }
}

export function attachSubtitleTrack(videoEl, trackMeta, cues = [], visible = false) {
  if (!videoEl || !trackMeta?.path || typeof videoEl.addTextTrack !== 'function') return null;
  let byPath = attachedTracks.get(videoEl);
  if (!byPath) {
    byPath = new Map();
    attachedTracks.set(videoEl, byPath);
  }

  const existing = byPath.get(trackMeta.path);
  if (existing) {
    existing.mode = visible ? 'showing' : 'disabled';
    if ((!existing.cues || existing.cues.length === 0) && cues.length > 0) {
      populateCues(existing, cues);
    }
    return existing;
  }

  const track = videoEl.addTextTrack('subtitles', trackMeta.label || 'Subtitles', trackMeta.lang || '');
  byPath.set(trackMeta.path, track);
  track.mode = visible ? 'showing' : 'disabled';
  populateCues(track, cues);
  return track;
}

export function syncSubtitleModes(videoEl, activePath) {
  if (!videoEl) return;
  const byPath = attachedTracks.get(videoEl);
  if (!byPath) return;
  for (const [path, track] of byPath.entries()) {
    track.mode = activePath && path === activePath ? 'showing' : 'disabled';
  }
}
