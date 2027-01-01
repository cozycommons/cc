import { z } from "zod";
import { getLanguage, languageIds, scoredLanguages, type LanguageId } from "../languages.ts";

export const Lane = z.enum(languageIds);
export type LaneType = LanguageId;
export const ScoredLane = z.enum(scoredLanguages);

export const Slug = z
  .string()
  .max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

export const MemberPath = z
  .string()
  .max(1024)
  // oxlint-disable-next-line no-control-regex -- rejects control characters on purpose
  .regex(/^(?!\/)(?!.*\/\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^\\?#\x00-\x1f\x7f]*[^\\?#\x00-\x1f\x7f/]$/)
  .describe("File path from the root of the Fridge library. Never a URL.");

// oxlint-disable-next-line no-control-regex -- rejects control characters on purpose
export const LibraryLabel = z.string().min(1).max(120).regex(/^[^\x00-\x1f\x7f/]+$/);

export const MediaRef = z
  .strictObject({ label: LibraryLabel, path: MemberPath })
  .describe("A Fridge file by library label and path. Store this, not a ticketed URL, which expires.");
export type MediaRef = z.infer<typeof MediaRef>;

export const CourseRef = z
  .strictObject({
    libraryLabel: LibraryLabel,
    lessonId: z.string().min(1).max(128),
    title: z.string().min(1).max(200),
    timestampSec: z
      .number()
      .nonnegative()
      .optional()
      .describe("Seconds from the start of the lesson's first video."),
  })
  .describe("Optional link to a lesson in Library, Original Courses.");
export type CourseRef = z.infer<typeof CourseRef>;
export const CourseRefs = z.array(CourseRef).max(12);

export const Band = z.int().min(1).max(4);
export const InterestScore = z
  .int()
  .min(0)
  .max(100)
  .describe("Editorial score for how interesting the moment is. 100 is best.");

const ms = z.int().nonnegative();
const LexKey = z
  .string()
  .max(240)
  .regex(new RegExp(`^(?:${languageIds.join("|")}):[^:]+:[^:]+$`))
  .describe("<lane>:<word>:<dictionary reading>");

const isHan = (value: string) => /^\p{Script=Han}$/u.test(value);
export const HanChar = z.string().min(1).max(2).refine(isHan, "Expected one Han character");

export function lexKeyOf(entry: { lane: LaneType; word: string; reading: string }): string {
  return `${entry.lane}:${entry.word}:${entry.reading}`;
}

export const WatchSyllableV3 = z.strictObject({
  char: HanChar,
  reading: z.string().min(1).max(12).describe("Numbered Jyutping (kei4) or tone-marked Pinyin (qí)."),
  tone: z.int().min(1).max(6).describe("Cantonese 1-6. Mandarin 1-4, and 5 for neutral."),
  startMs: ms,
  endMs: ms,
  timing: z.enum(["aligned", "interpolated"]),
  asrOk: z.boolean().describe("The recognizer got this syllable right on the actor. If false, never mark it red."),
});
export type WatchSyllableV3 = z.infer<typeof WatchSyllableV3>;

export const WatchWordV3 = z.strictObject({
  id: Slug,
  text: z.string().min(1).max(40),
  lexKey: LexKey,
  gloss: z.string().max(200).optional().describe("Meaning in this line, when it differs from the dictionary."),
  startMs: ms,
  endMs: ms,
  syllables: z.array(WatchSyllableV3).max(20).describe("One per Han character in text. Empty for a Latin word."),
});
export type WatchWordV3 = z.infer<typeof WatchWordV3>;

export const F0Track = z
  .strictObject({
    stepMs: z.literal(20),
    refHz: z.number().min(50).max(700).describe("The speaker's median pitch."),
    st10: z
      .array(z.int().min(-480).max(480).nullable())
      .min(1)
      .describe("Tenths of a semitone from refHz, one per step from the line's startMs. Null is unvoiced."),
  })
  .describe("The actor's measured pitch.");
export type F0Track = z.infer<typeof F0Track>;

export const LineAudio = z.strictObject({
  path: MemberPath,
  leadMs: z.int().min(0).max(1000).describe("Real clip audio kept before the line starts."),
  durationMs: z.int().positive(),
});

export const SHADOW_MIN_BASELINE = 0.8;

export const WatchLineV3 = z.strictObject({
  id: Slug,
  startMs: ms,
  endMs: ms,
  text: z.string().min(1).max(300),
  english: z.string().min(1).max(500),
  englishSource: z.enum(["human", "ai"]),
  words: z.array(WatchWordV3).min(1),
  audio: LineAudio,
  f0: F0Track.nullable(),
  shadow: z.strictObject({
    ok: z.boolean(),
    baseline: z.number().min(0).max(1).nullable().describe("Share of the actor's syllables the scorer gets right."),
  }),
  patternIds: z.array(Slug).max(12).optional(),
});
export type WatchLineV3 = z.infer<typeof WatchLineV3>;

export const LexEntry = z.strictObject({
  lane: Lane,
  word: z.string().min(1).max(40),
  reading: z.string().min(1).max(160),
  pos: z
    .enum([
      "noun", "verb", "adjective", "adverb", "pronoun", "number", "measure", "conjunction",
      "preposition", "particle", "interjection", "phrase", "name", "other",
    ])
    .nullable(),
  senses: z.array(z.string().min(1).max(400)).min(1),
  register: z.enum(["neutral", "colloquial", "slang", "formal", "written"]),
  freqBand: z.int().min(1).max(5).nullable().describe("1 is most common."),
  chars: z.array(
    z.strictObject({
      char: HanChar,
      reading: z.string().min(1).max(12),
      gloss: z.string().max(200),
      alsoIn: z.array(z.string().min(1).max(40)).max(12),
    }),
  ),
  source: z.enum(["typeduck", "cc-cedict", "curated"]).describe("Only sources we may redistribute."),
});
export type LexEntry = z.infer<typeof LexEntry>;

const Show = z.strictObject({ id: Slug, title: z.string().min(1).max(160) });

export function hanOf(text: string): string {
  return Array.from(text).filter(isHan).join("");
}

export const cantoneseReading = /^[a-z]+[1-6]$/;

export function readingProblem(lane: LaneType, reading: string, tone: number): string | null {
  const { label, readingSystem, tones } = getLanguage(lane);
  if (tones === 0) return `${label} has no tones to check`;
  if (readingSystem === "jyutping") {
    if (!cantoneseReading.test(reading)) return `${label} readings are numbered Jyutping, one syllable each`;
    return reading.endsWith(String(tone)) ? null : "Tone does not match the Jyutping number";
  }
  if (tone > tones) return `${label} tones run from 1 to ${tones}`;
  return /\d/.test(reading) ? `${label} readings are tone-marked Pinyin` : null;
}

export const WatchClipV3 = z
  .strictObject({
    version: z.literal(3),
    id: Slug,
    lane: Lane,
    title: z.string().min(1).max(200),
    show: Show,
    band: Band,
    kidSafe: z.boolean(),
    durationMs: z.int().positive(),
    video: z.strictObject({ path: MemberPath, width: z.int().positive(), height: z.int().positive() }),
    poster: z.strictObject({ path: MemberPath }),
    lines: z.array(WatchLineV3).min(1),
    lexicon: z.record(LexKey, LexEntry),
    patternTags: z.array(Slug).max(24),
    interestScore: InterestScore,
    courseRefs: CourseRefs.optional(),
  })
  .superRefine((clip, ctx) => {
    const fail = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
    const folder = `clips/${clip.id}/`;
    if (!clip.video.path.startsWith(folder)) fail(["video", "path"], `Must be inside ${folder}`);
    if (!clip.poster.path.startsWith(folder)) fail(["poster", "path"], `Must be inside ${folder}`);

    for (const [key, entry] of Object.entries(clip.lexicon)) {
      if (key !== lexKeyOf(entry) || entry.lane !== clip.lane) fail(["lexicon", key], "Key does not match its entry");
    }

    const lineIds = new Set<string>();
    const wordIds = new Set<string>();
    let lineCursor = 0;
    clip.lines.forEach((line, l) => {
      const at = ["lines", l];
      if (lineIds.has(line.id)) fail([...at, "id"], "Duplicate line id");
      lineIds.add(line.id);
      if (line.endMs <= line.startMs || line.endMs > clip.durationMs) fail([...at, "endMs"], "Line time is out of range");
      if (line.startMs < lineCursor) fail([...at, "startMs"], "Lines must be in time order");
      lineCursor = line.startMs;
      if (!line.audio.path.startsWith(folder)) fail([...at, "audio", "path"], `Must be inside ${folder}`);
      if (line.shadow.ok && (line.shadow.baseline ?? 0) < SHADOW_MIN_BASELINE) {
        fail([...at, "shadow"], `Shadowing needs a baseline of at least ${SHADOW_MIN_BASELINE}`);
      }
      if (line.f0 && line.f0.st10.length > Math.ceil((line.endMs - line.startMs) / line.f0.stepMs) + 1) {
        fail([...at, "f0", "st10"], "Pitch track is longer than the line");
      }
      for (const id of line.patternIds ?? []) {
        if (!clip.patternTags.includes(id)) fail([...at, "patternIds"], `${id} is missing from patternTags`);
      }

      let textCursor = 0;
      let timeCursor = line.startMs;
      line.words.forEach((word, w) => {
        const wordAt = [...at, "words", w];
        if (wordIds.has(word.id)) fail([...wordAt, "id"], "Duplicate word id");
        wordIds.add(word.id);
        const found = line.text.indexOf(word.text, textCursor);
        if (found === -1) fail([...wordAt, "text"], "Words must appear in the line, in order");
        else textCursor = found + word.text.length;
        if (word.startMs < timeCursor || word.endMs <= word.startMs || word.endMs > line.endMs) {
          fail([...wordAt, "startMs"], "Word times must increase and stay inside the line");
        }
        const entry = clip.lexicon[word.lexKey];
        if (!entry) fail([...wordAt, "lexKey"], "Missing from the clip's lexicon");
        else if (entry.word !== word.text) fail([...wordAt, "lexKey"], "Points at a different word");
        if (word.syllables.map((syllable) => syllable.char).join("") !== hanOf(word.text)) {
          fail([...wordAt, "syllables"], "Needs one syllable per Han character");
        }
        let syllableCursor = word.startMs;
        word.syllables.forEach((syllable, s) => {
          const syllableAt = [...wordAt, "syllables", s];
          if (syllable.startMs < syllableCursor || syllable.endMs <= syllable.startMs || syllable.endMs > word.endMs) {
            fail([...syllableAt, "startMs"], "Syllable times must increase and stay inside the word");
          }
          syllableCursor = syllable.endMs;
          const problem = readingProblem(clip.lane, syllable.reading, syllable.tone);
          if (problem) fail([...syllableAt, "reading"], problem);
        });
        timeCursor = word.endMs;
      });
    });
  });
export type WatchClipV3 = z.infer<typeof WatchClipV3>;

export const ExamplesIndex = z
  .strictObject({
    version: z.literal(1),
    entries: z.record(
      LexKey,
      z.strictObject({
        total: z.int().positive().describe("Every clip with this word, including those not listed."),
        refs: z
          .array(
            z.strictObject({
              clipId: Slug,
              lineId: Slug,
              wordId: Slug,
              text: z.string().min(1).max(300),
              english: z.string().max(500),
              audioPath: MemberPath,
            }),
          )
          .min(1)
          .max(20),
      }),
    ),
  })
  .superRefine((index, ctx) => {
    for (const [key, entry] of Object.entries(index.entries)) {
      if (entry.total < new Set(entry.refs.map((ref) => ref.clipId)).size) {
        ctx.addIssue({ code: "custom", path: ["entries", key, "total"], message: "Lower than the clips listed" });
      }
    }
  });
export type ExamplesIndex = z.infer<typeof ExamplesIndex>;

export const FeedCard = z.strictObject({
  clipId: Slug,
  lane: Lane,
  title: z.string().min(1).max(200),
  show: Show,
  band: Band,
  kidSafe: z.boolean(),
  durationMs: z.int().positive(),
  clipPath: MemberPath,
  videoPath: MemberPath,
  posterPath: MemberPath,
  patternTags: z.array(Slug).max(24),
  interestScore: InterestScore,
  courseRefs: CourseRefs.optional(),
});
export type FeedCard = z.infer<typeof FeedCard>;

export const Pattern = z.strictObject({
  id: Slug,
  lane: Lane,
  kind: z.enum(["glue", "structure"]),
  label: z.string().min(1).max(60),
  reading: z.string().min(1).max(160),
  gloss: z.string().min(1).max(200),
  template: z.string().max(120).optional().describe("For a structure, such as 雖然 A，但係 B."),
  courseRefs: CourseRefs.optional(),
});
export type Pattern = z.infer<typeof Pattern>;

export const GluePack = z.strictObject({
  id: Slug,
  lane: Lane,
  title: z.string().min(1).max(120),
  blurb: z.string().max(400),
  patternIds: z.array(Slug).min(1).max(24),
  moments: z.array(
    z.strictObject({
      patternId: Slug,
      clipId: Slug,
      lineId: Slug,
      note: z.string().max(300).describe("What the pattern does in this scene."),
      interestScore: InterestScore,
    }),
  ),
  courseRefs: CourseRefs.optional(),
});
export type GluePack = z.infer<typeof GluePack>;

export const FeedManifest = z
  .strictObject({
    version: z.literal(1),
    publishedAt: z.iso.datetime(),
    clips: z.array(FeedCard).describe("The general feed, in order."),
    patterns: z.array(Pattern),
    gluePacks: z.array(GluePack),
  })
  .superRefine((feed, ctx) => {
    const fail = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
    const clips = new Map(feed.clips.map((clip) => [clip.clipId, clip]));
    const patterns = new Map(feed.patterns.map((pattern) => [pattern.id, pattern]));
    if (clips.size !== feed.clips.length) fail(["clips"], "Duplicate clip id");
    if (patterns.size !== feed.patterns.length) fail(["patterns"], "Duplicate pattern id");
    if (new Set(feed.gluePacks.map((pack) => pack.id)).size !== feed.gluePacks.length) {
      fail(["gluePacks"], "Duplicate pack id");
    }
    feed.clips.forEach((clip, c) => {
      for (const tag of clip.patternTags) {
        if (patterns.get(tag)?.lane !== clip.lane) fail(["clips", c, "patternTags"], `Unknown ${clip.lane} pattern ${tag}`);
      }
    });
    feed.gluePacks.forEach((pack, p) => {
      for (const id of pack.patternIds) {
        if (patterns.get(id)?.lane !== pack.lane) fail(["gluePacks", p, "patternIds"], `Unknown ${pack.lane} pattern ${id}`);
      }
      pack.moments.forEach((moment, m) => {
        const at = ["gluePacks", p, "moments", m];
        if (!pack.patternIds.includes(moment.patternId)) fail([...at, "patternId"], "Not in this pack");
        const clip = clips.get(moment.clipId);
        if (!clip) fail([...at, "clipId"], "Not in the feed");
        else if (!clip.patternTags.includes(moment.patternId)) fail([...at, "clipId"], "Clip is not tagged with the pattern");
      });
    });
  });
export type FeedManifest = z.infer<typeof FeedManifest>;

export const BiteAudio = z.strictObject({
  ref: MediaRef,
  speakerId: Slug,
  source: z.enum(["native_clip", "native_recording", "neural"]).describe("Prefer in this order."),
  leadMs: z.int().min(0).max(1000),
  durationMs: z.int().positive(),
});
export type BiteAudio = z.infer<typeof BiteAudio>;

const BiteSyllable = WatchSyllableV3.pick({ char: true, reading: true, tone: true });
const BitePhrase = z.strictObject({
  id: Slug,
  text: z.string().min(1).max(200),
  english: z.string().min(1).max(300),
  syllables: z.array(BiteSyllable).max(40).describe("One per Han character. Empty for a language without tones."),
  audio: BiteAudio.nullable().describe("Null until good audio exists. Do not fill the gap with browser speech."),
  f0: F0Track.nullable(),
});
export type BitePhrase = z.infer<typeof BitePhrase>;

const biteBase = {
  id: Slug,
  lane: Lane,
  packId: Slug,
  title: z.string().min(1).max(120),
  intro: z.string().max(500),
  band: Band,
  kidSafe: z.boolean(),
  estSeconds: z.int().min(10).max(600),
  patternTags: z.array(Slug).max(12),
  courseRefs: CourseRefs.optional(),
};

export const BiteItem = z
  .discriminatedUnion("kind", [
    z.strictObject({ ...biteBase, kind: z.literal("clip"), clipId: Slug, lineIds: z.array(Slug).min(1).max(12) }),
    z.strictObject({ ...biteBase, kind: z.literal("cultural"), phrases: z.array(BitePhrase).min(1).max(12) }),
    z.strictObject({
      ...biteBase,
      kind: z.literal("speak"),
      phrases: z.array(BitePhrase).min(1).max(12),
      turns: z.array(z.strictObject({ role: z.enum(["partner", "learner"]), phraseId: Slug })).max(12),
    }),
    z.strictObject({
      ...biteBase,
      kind: z.literal("tone_pair"),
      speakerId: Slug.describe("The one voice for every phrase, so pitch can be compared."),
      phrases: z.array(BitePhrase).min(2).max(6),
    }),
  ])
  .superRefine((bite, ctx) => {
    if (bite.kind === "clip") return;
    const fail = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
    const ids = new Set(bite.phrases.map((phrase) => phrase.id));
    if (ids.size !== bite.phrases.length) fail(["phrases"], "Duplicate phrase id");
    bite.phrases.forEach((phrase, p) => {
      if (phrase.syllables.length === 0 && getLanguage(bite.lane).tones > 0) fail(["phrases", p, "syllables"], "Needs at least one syllable");
      if (phrase.syllables.map((syllable) => syllable.char).join("") !== hanOf(phrase.text)) {
        fail(["phrases", p, "syllables"], "Needs one syllable per Han character");
      }
      phrase.syllables.forEach((syllable, s) => {
        const problem = readingProblem(bite.lane, syllable.reading, syllable.tone);
        if (problem) fail(["phrases", p, "syllables", s, "reading"], problem);
      });
    });
    if (bite.kind === "speak") {
      bite.turns.forEach((turn, t) => {
        if (!ids.has(turn.phraseId)) fail(["turns", t, "phraseId"], "Unknown phrase");
      });
    }
    if (bite.kind === "tone_pair") {
      const sounds = new Set(bite.phrases.map((phrase) => phrase.syllables.map((s) => toneless(s.reading)).join(" ")));
      const tones = new Set(bite.phrases.map((phrase) => phrase.syllables.map((s) => s.tone).join(" ")));
      if (sounds.size !== 1) fail(["phrases"], "Tone pairs must share the same sounds");
      if (tones.size !== bite.phrases.length) fail(["phrases"], "Tone pairs must differ in tone");
      bite.phrases.forEach((phrase, p) => {
        if (phrase.audio?.speakerId !== bite.speakerId) {
          fail(["phrases", p, "audio"], `Every tone-pair phrase needs audio from ${bite.speakerId}`);
        }
      });
    }
  });
export type BiteItem = z.infer<typeof BiteItem>;

export function toneless(reading: string): string {
  return reading.normalize("NFD").replace(/[\u0300\u0301\u0304\u030c\d]/g, "").normalize("NFC");
}

export const BitesManifest = z
  .strictObject({
    version: z.literal(1),
    publishedAt: z.iso.datetime(),
    packs: z.array(z.strictObject({ id: Slug, lane: Lane, title: z.string().min(1).max(120) })),
    bites: z.array(BiteItem),
  })
  .superRefine((manifest, ctx) => {
    const packs = new Map(manifest.packs.map((pack) => [pack.id, pack]));
    if (packs.size !== manifest.packs.length) ctx.addIssue({ code: "custom", path: ["packs"], message: "Duplicate pack id" });
    if (new Set(manifest.bites.map((bite) => bite.id)).size !== manifest.bites.length) {
      ctx.addIssue({ code: "custom", path: ["bites"], message: "Duplicate bite id" });
    }
    manifest.bites.forEach((bite, b) => {
      if (packs.get(bite.packId)?.lane !== bite.lane) {
        ctx.addIssue({ code: "custom", path: ["bites", b, "packId"], message: "Unknown pack for this lane" });
      }
    });
  });
export type BitesManifest = z.infer<typeof BitesManifest>;
