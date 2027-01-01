import { z } from "zod";
import { Lane } from "./contracts/watch.ts";
import { CardText, ReviewExtras } from "./contracts/words.ts";
import { DEFAULT_LANGUAGE, starterLanguages } from "./languages.ts";

export { Lane, type LaneType } from "./contracts/watch.ts";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const ScriptMode = z.enum(["traditional", "simplified"]);

function isAllowedPluginUrl(raw: string): boolean {
  if (raw === "") return true;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === "https:") return true;
  if (
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
  ) {
    return true;
  }
  return false;
}

export const PrefsPatch = z.strictObject({
  /** The app draws a road, a scene and starter bites in this language, so it must have them. */
  primary_lane: z.enum(starterLanguages).optional(),
  bridge_visible: z.boolean().optional(),
  script_mode: ScriptMode.optional(),
  local_plugin_url: z
    .string()
    .trim()
    .max(300)
    .refine(isAllowedPluginUrl, "Plugin URL must use https:// or http://localhost")
    .optional(),
});

export const LevelSetInput = z.strictObject({
  lane: Lane,
  ear_band: z.number().int().min(1).max(4),
  tone_score: z.number().min(0).max(100),
  read_band: z.number().int().min(1).max(4),
  speak_band: z.number().int().min(1).max(4),
  summary: z.string().trim().max(400).default(""),
});

export const ReviewInput = z.strictObject({
  card_id: z.string().trim().min(1).max(128),
  rating: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  ...ReviewExtras.shape,
});

export const CardCreateInput = z.strictObject({
  source_kind: z.string().trim().min(1).max(40).default("custom"),
  source_id: z.string().trim().max(128).optional(),
  pack_id: z.string().trim().max(80).default(""),
  canto_trad: z.string().trim().max(300).default(""),
  canto_jyutping: z.string().trim().max(400).default(""),
  mando_trad: z.string().trim().max(300).default(""),
  mando_pinyin: z.string().trim().max(400).default(""),
  /** Any language, including the two above. An entry here wins over its older field. */
  texts: z.partialRecord(Lane, CardText).default({}),
  english: z.string().trim().min(1).max(300),
  bridge_note: z.string().trim().max(500).default(""),
});

export const PackImportInput = z.strictObject({
  pack_id: z.string().trim().min(1).max(80),
  item_id: z.string().trim().min(1).max(128).optional(),
});

export const CorpusItemInput = z.strictObject({
  language: Lane.default(DEFAULT_LANGUAGE),
  text: z.string().trim().min(1).max(300),
  reading: z.string().trim().max(400).default(""),
  english: z.string().trim().max(300).default(""),
  source_label: z.string().trim().max(80).default("personal"),
  notes: z.string().trim().max(500).default(""),
  tags: z.array(z.string().trim().min(1).max(40)).max(12).default([]),
});

export const CorpusIngestInput = z.strictObject({
  items: z.array(CorpusItemInput).min(1).max(100),
  add_to_review: z.boolean().default(false),
});

export const TutorSessionInput = z.strictObject({
  lane: Lane,
  title: z.string().trim().min(1).max(140),
  raw_notes: z.string().trim().min(1).max(12000),
  ingest_lines: z.boolean().default(true),
  add_to_review: z.boolean().default(false),
});

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export const CourseProgressInput = z.strictObject({
  lesson_id: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .refine((value) => !hasControlChar(value), "lesson_id must not contain control characters"),
  course_id: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .refine((value) => !hasControlChar(value), "course_id must not contain control characters"),
  completed: z.boolean(),
});
