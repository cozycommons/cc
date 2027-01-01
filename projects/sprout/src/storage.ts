import { createHash, timingSafeEqual } from "node:crypto";
import { getLanguage, isSupportedLanguage, languageIds } from "./languages.ts";

/** What each learner table holds besides `user_id`, which decides whose row it is and never leaves the object. */
export const learnerColumns = {
  learner_prefs: ["primary_lane", "bridge_visible", "script_mode", "local_plugin_url", "updated_at"],
  level_profiles: ["lane", "ear_band", "tone_score", "read_band", "speak_band", "summary", "updated_at"],
  ear_cards: [
    "id", "source_kind", "source_id", "pack_id", "canto_trad", "canto_jyutping",
    "mando_trad", "mando_pinyin", "english", "bridge_note", "stability",
    "difficulty", "reps", "lapses", "due_at", "last_reviewed_at", "created_at",
  ],
  review_logs: ["id", "card_id", "rating", "reviewed_at", "hint", "mode"],
  user_corpus: ["id", "language", "text", "reading", "english", "source_label", "notes", "tags", "created_at"],
  tutor_sessions: ["id", "lane", "title", "raw_notes", "extracted_count", "created_at"],
  course_progress: ["lesson_id", "course_id", "completed_at"],
  known_words: ["lane", "word", "reading", "source", "known_at"],
  saved_words: [
    "card_id", "lane", "word", "reading", "clip_id", "line_id", "word_id", "line_text",
    "line_english", "clip_audio_ref", "memory_trick", "created_at",
  ],
  saved_lines: ["clip_id", "line_id", "lane", "text", "english", "clip_audio_ref", "created_at"],
  user_prefs: [
    "strictness", "heritage_tolerance", "reading_mode", "display_opts", "voice_ref",
    "audience_preset", "onboarding_completed", "focus_node_ids", "avatar_id", "journey_marks", "updated_at",
  ],
  graph_progress: ["node_id", "mastery", "updated_at"],
  bite_history: ["bite_id", "day", "lane", "feedback", "seen_at"],
  solo_days: ["lane", "day", "bites"],
  card_texts: ["card_id", "lang", "text", "reading", "notes", "audio_ref"],
  level_lines: [
    "lane", "line", "level", "source", "note", "changed_day", "next_level", "next_day", "reach_day", "floor_day", "revisit", "mixed_until",
  ],
  level_checks: ["lane", "player", "background", "speaks_other", "day"],
  level_events: ["seq", "lane", "line", "kind", "level", "item", "hit", "day"],
} as const satisfies Record<string, readonly string[]>;

export type LearnerTable = keyof typeof learnerColumns;
/** Cards come before their texts, which refer to them. */
export const learnerTables = Object.keys(learnerColumns) as LearnerTable[];

/** Use this instead of `*`, so an answer never carries `user_id`. */
export const columnsOf = (table: LearnerTable) => learnerColumns[table].join(", ");

export type SqlValue = string | number | null;
export type SqlRow = Record<string, SqlValue>;

export interface SproutStorage {
  query<T extends SqlRow = SqlRow>(sql: string, ...bindings: SqlValue[]): T[];
  transaction<T>(callback: () => T): T;
}

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

const sha256 = (value: string) => createHash("sha256").update(value).digest();

export function sameSecret(supplied: string, expected: string): boolean {
  return timingSafeEqual(sha256(supplied), sha256(expected));
}

export function matchesFingerprint(supplied: string, fingerprint: string): boolean {
  return /^[0-9a-f]{64}$/.test(fingerprint) && timingSafeEqual(sha256(supplied), Buffer.from(fingerprint, "hex"));
}

export function hasMigrationToken(request: Request, token?: string): boolean {
  if (!token) return false;
  return sameSecret(request.headers.get("Authorization") ?? "", `Bearer ${token}`);
}

const MAX_IMPORT_ROWS = 5000;
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateCourseProgressRow(rec: Record<string, unknown>): void {
  const lessonId = rec.lesson_id;
  const courseId = rec.course_id;
  const completedAt = rec.completed_at;
  if (
    typeof lessonId !== "string" ||
    lessonId.trim().length === 0 ||
    lessonId.trim().length > 128 ||
    hasControlChar(lessonId)
  ) {
    throw new Error("Invalid course_progress.lesson_id");
  }
  if (
    typeof courseId !== "string" ||
    courseId.trim().length === 0 ||
    courseId.trim().length > 128 ||
    hasControlChar(courseId)
  ) {
    throw new Error("Invalid course_progress.course_id");
  }
  if (
    typeof completedAt !== "string" ||
    completedAt.trim().length === 0 ||
    hasControlChar(completedAt) ||
    Number.isNaN(Date.parse(completedAt))
  ) {
    throw new Error("Invalid course_progress.completed_at");
  }
}

type Row = Record<string, unknown>;
const rowsOf = (tables: Row, table: LearnerTable) =>
  (Array.isArray(tables[table]) ? tables[table].filter((row) => row && typeof row === "object") : []) as Row[];

/** Where each imported card goes: over the stored card with its source, else under its own ID. Checks `card_texts` against those cards. */
function planCards(storage: SproutStorage, userId: string, tables: Row): Map<unknown, string> {
  const cards = new Map(rowsOf(tables, "ear_cards").map((card) => [card.id, card]));
  const ids = new Map<unknown, string>();
  for (const { id, source_kind, source_id } of cards.values()) {
    if (typeof id !== "string" || !id) throw new Error("Invalid ear_cards.id");
    if (typeof source_kind !== "string" || typeof source_id !== "string") continue;
    const [stored] = storage.query<{ id: string }>(
      "SELECT id FROM ear_cards WHERE user_id = ? AND source_kind = ? AND source_id = ? AND source_id != ''", userId, source_kind, source_id,
    );
    if (stored) ids.set(id, stored.id);
  }
  const taken = new Set<unknown>(ids.values());
  for (const id of cards.keys()) if (!ids.has(id)) ids.set(id, taken.has(id) ? crypto.randomUUID() : String(id));

  const planned = new Map<string, Row>();
  for (const card of rowsOf(tables, "ear_cards")) planned.set(ids.get(card.id)!, { ...planned.get(ids.get(card.id)!), ...card });
  const texts = new Map<string, string>();
  for (const { card_id, lang, text } of rowsOf(tables, "card_texts")) {
    if (typeof card_id !== "string" || !isSupportedLanguage(lang) || typeof text !== "string" || !text) throw new Error("Invalid card_texts row");
    const id = ids.get(card_id) ?? card_id;
    const field = getLanguage(lang).bundled?.text ?? "id";
    const value = planned.get(id)?.[field] ?? storage.query("SELECT * FROM ear_cards WHERE user_id = ? AND id = ?", userId, id)[0]?.[field];
    if (value === undefined) throw new Error("card_texts has no card");
    if (field !== "id" && value !== text) throw new Error("card_texts contradicts its card");
    if ((texts.get(`${lang} ${id}`) ?? text) !== text) throw new Error("card_texts has two texts for one card and language");
    texts.set(`${lang} ${id}`, text);
  }
  return ids;
}

/** These update in place: replacing a card would delete its texts in every language. */
const UPSERT_KEYS: Partial<Record<LearnerTable, string>> = { ear_cards: "user_id, id", card_texts: "user_id, card_id, lang" };

/** A value or row that no table here can hold. */
export class InvalidRow extends Error {}

export function sqlValue(value: unknown): SqlValue {
  if (value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) return value;
  throw new InvalidRow("Invalid column value");
}

/** Writes one row for `userId`. Only known columns are read, so nothing in `row` can name another learner. */
export function putLearnerRow(storage: SproutStorage, userId: string, table: LearnerTable, row: Row): void {
  const cols = learnerColumns[table].filter((col) => row[col] !== undefined);
  if (cols.length === 0) throw new InvalidRow("Invalid row");
  const values = cols.map((col) => sqlValue(row[col]));
  const key = UPSERT_KEYS[table];
  const upsert = key ? `ON CONFLICT (${key}) DO UPDATE SET ${cols.map((col) => `${col} = excluded.${col}`).join(", ")}` : "";
  storage.query(
    `INSERT ${key ? "" : "OR REPLACE "}INTO ${table} (user_id, ${cols.join(", ")}) VALUES (?, ${cols.map(() => "?").join(", ")}) ${upsert}`,
    userId,
    ...values,
  );
}

export async function migrationRequest(
  request: Request,
  path: string,
  storage: SproutStorage,
  userId: string,
  token?: string,
): Promise<Response> {
  if (!hasMigrationToken(request, token)) {
    return json({ detail: "Not Found" }, 404);
  }
  if (request.method === "GET" && path === "/_admin/export") {
    const dump: Record<string, SqlRow[]> = {};
    for (const table of learnerTables) {
      const orderClause = table === "course_progress" ? " ORDER BY completed_at ASC, lesson_id ASC" : "";
      // Backups have always given the two one-row tables this ID.
      const id = table === "learner_prefs" || table === "user_prefs" ? "1 AS id, " : "";
      dump[table] = storage.query(`SELECT ${id}${columnsOf(table)} FROM ${table} WHERE user_id = ?${orderClause}`, userId);
    }
    return json({ version: 1, tables: dump });
  }
  if (request.method !== "POST" || path !== "/_admin/import") {
    return json({ detail: "Not Found" }, 404);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ detail: "Invalid JSON body" }, 422);
  }
  if (!body || typeof body !== "object" || !("tables" in body)) {
    return json({ detail: "Expected { tables: { ... } }" }, 422);
  }
  const tables = (body as { tables: unknown }).tables;
  if (!tables || typeof tables !== "object" || Array.isArray(tables)) {
    return json({ detail: "Expected tables object" }, 422);
  }

  try {
    const imported = storage.transaction(() => {
      const counts: Record<string, number> = {};
      const tableRecord = tables as Record<string, unknown>;
      const cardIds = planCards(storage, userId, tableRecord);
      for (const table of learnerTables) {
        if (!Object.prototype.hasOwnProperty.call(tableRecord, table)) continue;
        const rows = tableRecord[table];
        if (rows === undefined) continue;
        if (!Array.isArray(rows)) throw new Error("Expected array for table");
        if (rows.length > MAX_IMPORT_ROWS * (table === "card_texts" ? languageIds.length : 1)) throw new Error("Too many rows");
        for (const row of rows) {
          if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Invalid row");
          const rec = { ...row } as Row;
          if (table === "course_progress") {
            validateCourseProgressRow(rec);
            for (const col of ["lesson_id", "course_id"]) rec[col] = String(rec[col]).trim();
          }
          for (const col of table === "ear_cards" ? ["id"] : ["card_id"]) rec[col] = cardIds.get(rec[col]) ?? rec[col];
          putLearnerRow(storage, userId, table, rec);
        }
        counts[table] = rows.length;
      }
      return counts;
    });
    return json({ imported });
  } catch {
    return json({ detail: "Import payload rejected" }, 422);
  }
}
