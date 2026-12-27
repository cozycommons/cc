import { z } from "zod";
import { NodeId } from "./graph.ts";
import { Strictness } from "./speech.ts";
import { AvatarId } from "./table.ts";
import { Lane, MediaRef, Slug } from "./watch.ts";

const Word = z.string().trim().min(1).max(40);
const Reading = z.string().trim().max(160);
const LineText = z.string().trim().max(300);
const LineEnglish = z.string().trim().max(500);
const MemoryTrick = z.string().trim().max(500);
const EntryId = z.union([Slug, z.literal("")]);

export const SavedWord = z.strictObject({
  card_id: z.string().min(1).max(128),
  lane: Lane,
  word: Word,
  reading: Reading,
  clip_id: EntryId,
  line_id: EntryId,
  word_id: EntryId,
  line_text: LineText,
  line_english: LineEnglish,
  clip_audio_ref: MediaRef.nullable().describe("The actor's own audio for the line. Play this before any synthetic voice."),
  memory_trick: MemoryTrick,
  created_at: z.iso.datetime(),
});
export type SavedWord = z.infer<typeof SavedWord>;

export const CardText = z.strictObject({
  text: z.string().trim().min(1).max(240),
  reading: z.string().trim().max(400).default(""),
  notes: z.string().trim().max(400).default(""),
  audio_ref: MediaRef.nullable().default(null),
});
export type CardText = z.infer<typeof CardText>;

export const SaveWordInput = SavedWord.omit({ card_id: true, created_at: true, memory_trick: true }).extend({
  english: z.string().trim().min(1).max(300),
  memory_trick: MemoryTrick.default(""),
});
export type SaveWordInput = z.input<typeof SaveWordInput>;

export const SavedWordPatch = z.strictObject({ memory_trick: MemoryTrick });
export type SavedWordPatch = z.infer<typeof SavedWordPatch>;

export const KnownWord = z.strictObject({
  lane: Lane,
  word: Word,
  reading: Reading,
  source: z.enum(["tap", "review"]),
  known_at: z.iso.datetime(),
});
export type KnownWord = z.infer<typeof KnownWord>;

export const KnownWordInput = KnownWord.pick({ lane: true, word: true, reading: true }).extend({ known: z.boolean() });
export type KnownWordInput = z.infer<typeof KnownWordInput>;

export const SavedLine = z.strictObject({
  clip_id: Slug,
  line_id: Slug,
  lane: Lane,
  text: LineText.min(1),
  english: LineEnglish,
  clip_audio_ref: MediaRef.nullable(),
  created_at: z.iso.datetime(),
});
export type SavedLine = z.infer<typeof SavedLine>;

export const SaveLineInput = SavedLine.omit({ created_at: true });
export type SaveLineInput = z.infer<typeof SaveLineInput>;

export const DisplayOpts = z.strictObject({
  color: z.enum(["tone", "none"]),
  contours: z.boolean(),
  wordUnderlines: z.boolean(),
  wholeLineLit: z.boolean(),
  textStep: z.literal([0, 1, 2, 3]),
  thinHanzi: z.boolean(),
});
export type DisplayOpts = z.infer<typeof DisplayOpts>;

const Hz = z.number().min(50).max(700);
export const VoiceRef = z
  .strictObject({ medianHz: Hz, p10Hz: Hz, p90Hz: Hz })
  .refine((voice) => voice.p10Hz <= voice.medianHz && voice.medianHz <= voice.p90Hz, "Expected p10 <= median <= p90");
export type VoiceRef = z.infer<typeof VoiceRef>;

export const ReadingMode = z.enum(["both", "reading", "hanzi"]);
export type ReadingMode = z.infer<typeof ReadingMode>;

export const AudiencePreset = z.enum(["adult", "kids"]);
export type AudiencePreset = z.infer<typeof AudiencePreset>;

export const JourneyMarks = z
  .record(Slug, z.enum(["known", "skipped"]))
  .refine((marks) => Object.keys(marks).length <= 100, "Too many marked stops");
export type JourneyMarks = z.infer<typeof JourneyMarks>;

export const UserPrefs = z.strictObject({
  strictness: Strictness,
  heritage_tolerance: z.boolean(),
  reading_mode: ReadingMode,
  display_opts: DisplayOpts,
  voice_ref: VoiceRef.nullable(),
  audience_preset: AudiencePreset.nullable(),
  onboarding_completed: z.boolean(),
  focus_node_ids: z.array(NodeId).max(12),
  avatar_id: AvatarId.nullable(),
  journey_marks: JourneyMarks,
  updated_at: z.iso.datetime().nullable(),
});
export type UserPrefs = z.infer<typeof UserPrefs>;

export const UserPrefsPatch = UserPrefs.omit({ updated_at: true })
  .extend({ display_opts: DisplayOpts.partial() })
  .partial();
export type UserPrefsPatch = z.infer<typeof UserPrefsPatch>;

export const ReviewMode = z.enum(["flip", "speak", "match"]);
export type ReviewMode = z.infer<typeof ReviewMode>;

export const ReviewExtras = z.strictObject({
  hint: z.boolean().default(false),
  mode: ReviewMode.default("flip"),
});
export type ReviewExtras = z.input<typeof ReviewExtras>;
