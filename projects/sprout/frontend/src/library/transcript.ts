/** Times are in seconds on the video clock. Imported text always renders as text. */
export interface TranscriptCue {
  start: number;
  end: number;
  text: string;
  reading?: string;
  english?: string;
}

export interface Transcript {
  source: string;
  machine?: boolean;
  cues: TranscriptCue[];
}

export const MAX_SUBTITLE_BYTES = 4 * 1024 * 1024;
const MAX_LINES = 20_000;
const MAX_TIME = 7 * 24 * 3600;
const invalid = () => new Error("Use an SRT, WebVTT or Sprout JSON file with timed lines.");

function checkedText(value: unknown, limit = 1500): string {
  if (typeof value !== "string" || value.length > limit) throw invalid();
  return value.trim();
}

function checkCue(input: unknown): TranscriptCue {
  if (typeof input !== "object" || !input) throw invalid();
  const { start, end, text, reading, english } = input as TranscriptCue;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > MAX_TIME) {
    throw invalid();
  }
  const body = checkedText(text);
  if (!body) throw invalid();
  return {
    start, end, text: body,
    ...(reading != null && { reading: checkedText(reading) }),
    ...(english != null && { english: checkedText(english) }),
  };
}

export function parseTranscript(raw: unknown): Transcript {
  if (!raw || typeof raw !== "object") throw invalid();
  const { cues, source, machine } = raw as Transcript;
  if (!Array.isArray(cues) || !cues.length || cues.length > MAX_LINES) throw invalid();
  return {
    source: source == null ? "Subtitles" : checkedText(source, 100) || "Subtitles",
    machine: machine === true,
    cues: cues.map(checkCue).sort((a, b) => a.start - b.start),
  };
}

function seconds(stamp: string): number {
  const match = /^(?:(\d{1,3}):)?([0-5]?\d):([0-5]\d)[,.](\d{1,3})$/.exec(stamp);
  if (!match) throw invalid();
  return Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number("0." + match[4]);
}

export function parseSubtitles(input: string): Transcript {
  const data = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (data.length > MAX_SUBTITLE_BYTES) throw invalid();
  if (data.startsWith("{")) {
    try {
      return parseTranscript(JSON.parse(data));
    } catch {
      throw invalid();
    }
  }
  const cues: TranscriptCue[] = [];
  for (const block of data.split(/\n[ \t]*\n+/)) {
    if (/^(?:NOTE|STYLE|REGION|WEBVTT)(?:\s|$)/.test(block)) continue;
    const rows = block.split("\n");
    const i = rows[0].includes("-->") ? 0 : 1;
    const match = /^\s*(\S+)\s*-->\s*(\S+)/.exec(rows[i] ?? "");
    if (!match) continue;
    const text = rows.slice(i + 1).join(" ").replace(/<[^>]*>|\{\\[^}]*\}/g, "")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").trim();
    if (text) cues.push({ start: seconds(match[1]), end: seconds(match[2]), text });
  }
  return parseTranscript({ source: "Local subtitles", cues });
}

// Upper bounds let us stop at a gap even when some cues overlap.
const latestEnd = new WeakMap<readonly TranscriptCue[], number[]>();

/** Retain the last line between utterances so it can still be replayed or saved. */
export function lastSpokenLine(lines: readonly TranscriptCue[], time: number): number {
  let low = 0;
  let high = lines.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (lines[mid].start <= time) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

/** Strict subtitle clock, including overlaps and gaps. */
export function cueAt(lines: readonly TranscriptCue[], time: number): number {
  let ends = latestEnd.get(lines);
  if (!ends) {
    let maximum = 0;
    ends = lines.map((line) => (maximum = Math.max(line.end, maximum)));
    latestEnd.set(lines, ends);
  }
  for (let i = lastSpokenLine(lines, time); i >= 0 && ends[i] > time; i--) {
    if (lines[i].end > time) return i;
  }
  return -1;
}

export function normalizeSearch(value: string): string {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/(?:season|s)\s*0*(\d+)[ ._-]*(?:episode|ep?)\s*0*(\d+)/g, " s$1e$2 ")
    .replace(/[^\p{Letter}\p{Number}]+/gu, " ").trim();
}

export function searchLine(cue: TranscriptCue): string {
  const reading = normalizeSearch(cue.reading ?? "");
  const body = normalizeSearch(cue.text);
  return [body, body.replace(/(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu, ""),
    reading, reading.replace(/[1-6]/g, ""), normalizeSearch(cue.english ?? "")].join(" | ");
}

/** Dialogue is a phrase. Matching individual syllables anywhere in a line changes its meaning. */
export function matchesLine(haystack: string, phrase: string): boolean {
  if (!phrase) return true;
  if (/\p{Script=Han}/u.test(phrase)) return haystack.includes(phrase.replace(/(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu, ""));
  return (" " + haystack + " ").includes(" " + phrase + " ");
}

export function matchesQuery(haystack: string, words: readonly string[]): boolean {
  return words.every((word) => /^s\d+e\d+$/.test(word)
    ? haystack.split(" ").includes(word)
    : haystack.includes(word));
}

export const MAX_PACK_BYTES = 16 * 1024 * 1024;

export type Glossary = Record<string, [reading: string, meaning: string]>;
export interface TranscriptPack {
  tracks: Map<string, Transcript>;
  posters: Map<string, string>;
  glossary: Glossary;
  credit?: string;
}

/** Local packs pair subtitles with titles already visible to this viewer. No new sources or permissions. */
export function parseTranscriptPack(text: string, visible: ReadonlySet<string>): TranscriptPack {
  if (text.length > MAX_PACK_BYTES) throw invalid();
  const raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (raw?.format !== "sprout-transcripts-1" || !raw.tracks || typeof raw.tracks !== "object" || Array.isArray(raw.tracks)) {
    throw invalid();
  }
  const tracks = new Map<string, Transcript>();
  let lines = 0;
  for (const [id, value] of Object.entries(raw.tracks)) {
    if (!visible.has(id)) continue;
    const track = parseTranscript(value);
    lines += track.cues.length;
    if (lines > 100_000) throw invalid();
    tracks.set(id, track);
  }
  const glossary: Glossary = Object.create(null);
  if (raw.glossary && typeof raw.glossary === "object") {
    for (const [word, entry] of Object.entries(raw.glossary)) {
      if (!/^\p{Script=Han}{1,7}$/u.test(word) || !Array.isArray(entry)) continue;
      if (typeof entry[0] !== "string" || !entry[0] || entry[0].length > 100 ||
        typeof entry[1] !== "string" || !entry[1] || entry[1].length > 250) continue;
      glossary[word] = [entry[0], entry[1]];
    }
  }
  const posters = new Map<string, string>();
  for (const id of tracks.keys()) {
    const value = raw.posters?.[id];
    if (typeof value === "string" && value.length < 500_000 && /^data:image\/jpeg;base64,[a-z0-9+/]+=*$/i.test(value)) {
      posters.set(id, value);
    }
  }
  const credit = typeof raw.credit === "string" ? raw.credit.slice(0, 350) : undefined;
  return { tracks, glossary, posters, credit };
}
