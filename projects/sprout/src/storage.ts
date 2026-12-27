import { createHash, timingSafeEqual } from "node:crypto";
import { getLanguage, isSupportedLanguage, languageIds } from "./languages.ts";

export const sproutSchemaStatements = [
  `CREATE TABLE IF NOT EXISTS learner_prefs (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    primary_lane TEXT NOT NULL DEFAULT 'cantonese',
    bridge_visible INTEGER NOT NULL DEFAULT 1,
    script_mode TEXT NOT NULL DEFAULT 'traditional',
    local_plugin_url TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS level_profiles (
    lane TEXT PRIMARY KEY,
    ear_band INTEGER NOT NULL DEFAULT 1,
    tone_score REAL NOT NULL DEFAULT 0,
    read_band INTEGER NOT NULL DEFAULT 1,
    speak_band INTEGER NOT NULL DEFAULT 1,
    summary TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ear_cards (
    id TEXT PRIMARY KEY,
    source_kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    pack_id TEXT NOT NULL DEFAULT '',
    canto_trad TEXT NOT NULL DEFAULT '',
    canto_jyutping TEXT NOT NULL DEFAULT '',
    mando_trad TEXT NOT NULL DEFAULT '',
    mando_pinyin TEXT NOT NULL DEFAULT '',
    english TEXT NOT NULL,
    bridge_note TEXT NOT NULL DEFAULT '',
    stability REAL NOT NULL DEFAULT 1.0,
    difficulty REAL NOT NULL DEFAULT 5.0,
    reps INTEGER NOT NULL DEFAULT 0,
    lapses INTEGER NOT NULL DEFAULT 0,
    due_at REAL NOT NULL,
    last_reviewed_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS review_logs (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL,
    rating INTEGER NOT NULL,
    reviewed_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS user_corpus (
    id TEXT PRIMARY KEY,
    language TEXT NOT NULL,
    text TEXT NOT NULL,
    reading TEXT NOT NULL DEFAULT '',
    english TEXT NOT NULL DEFAULT '',
    source_label TEXT NOT NULL DEFAULT 'personal',
    notes TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    UNIQUE(language, text)
  )`,
  `CREATE TABLE IF NOT EXISTS tutor_sessions (
    id TEXT PRIMARY KEY,
    lane TEXT NOT NULL,
    title TEXT NOT NULL,
    raw_notes TEXT NOT NULL,
    extracted_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS course_progress (
    lesson_id TEXT PRIMARY KEY,
    course_id TEXT NOT NULL,
    completed_at TEXT NOT NULL
  )`,
];

export const sproutIndexes = [
  "CREATE UNIQUE INDEX IF NOT EXISTS ear_cards_source_unique ON ear_cards(source_kind, source_id) WHERE source_id != ''",
  "CREATE INDEX IF NOT EXISTS ear_cards_due_idx ON ear_cards(due_at)",
  "CREATE INDEX IF NOT EXISTS user_corpus_lang_created_idx ON user_corpus(language, created_at DESC)",
  "CREATE INDEX IF NOT EXISTS tutor_sessions_created_idx ON tutor_sessions(created_at DESC)",
  "CREATE INDEX IF NOT EXISTS course_progress_course_idx ON course_progress(course_id)",
];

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

const EXPORT_TABLES = [
  "learner_prefs",
  "level_profiles",
  "ear_cards",
  "review_logs",
  "user_corpus",
  "tutor_sessions",
  "course_progress",
  "known_words",
  "saved_words",
  "saved_lines",
  "user_prefs",
  "my_tables",
  "graph_progress",
  "bite_history",
  "solo_days",
  "card_texts",
] as const;

type ExportTable = (typeof EXPORT_TABLES)[number];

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
const rowsOf = (tables: Row, table: ExportTable) =>
  (Array.isArray(tables[table]) ? tables[table].filter((row) => row && typeof row === "object") : []) as Row[];

/** Where each imported card goes: over the stored card with its source, else under its own ID. Checks `card_texts` against those cards. */
function planCards(storage: SproutStorage, tables: Row): Map<unknown, string> {
  const cards = new Map(rowsOf(tables, "ear_cards").map((card) => [card.id, card]));
  const ids = new Map<unknown, string>();
  for (const { id, source_kind, source_id } of cards.values()) {
    if (typeof id !== "string" || !id) throw new Error("Invalid ear_cards.id");
    if (typeof source_kind !== "string" || typeof source_id !== "string") continue;
    const [stored] = storage.query<{ id: string }>("SELECT id FROM ear_cards WHERE source_kind = ? AND source_id = ? AND source_id != ''", source_kind, source_id);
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
    const value = planned.get(id)?.[field] ?? storage.query("SELECT * FROM ear_cards WHERE id = ?", id)[0]?.[field];
    if (value === undefined) throw new Error("card_texts has no card");
    if (field !== "id" && value !== text) throw new Error("card_texts contradicts its card");
    if ((texts.get(`${lang} ${id}`) ?? text) !== text) throw new Error("card_texts has two texts for one card and language");
    texts.set(`${lang} ${id}`, text);
  }
  return ids;
}

/** These update in place: replacing a card would delete its texts in every language. */
const UPSERT_KEYS: Partial<Record<ExportTable, string>> = { ear_cards: "id", card_texts: "card_id, lang" };

export async function migrationRequest(
  request: Request,
  path: string,
  storage: SproutStorage,
  token?: string,
): Promise<Response> {
  if (!hasMigrationToken(request, token)) {
    return json({ detail: "Not Found" }, 404);
  }
  if (request.method === "GET" && path === "/_admin/export") {
    const dump: Record<string, SqlRow[]> = {};
    for (const table of EXPORT_TABLES) {
      const orderClause = table === "course_progress" ? " ORDER BY completed_at ASC, lesson_id ASC" : "";
      dump[table] = storage.query(`SELECT * FROM ${table}${orderClause}`);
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

  const allowedColumns: Record<ExportTable, readonly string[]> = {
    learner_prefs: ["id", "primary_lane", "bridge_visible", "script_mode", "local_plugin_url", "updated_at"],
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
      "id", "strictness", "heritage_tolerance", "reading_mode", "display_opts", "voice_ref",
      "audience_preset", "onboarding_completed", "focus_node_ids", "avatar_id", "journey_marks", "updated_at",
    ],
    my_tables: ["table_id", "name", "joined_at"],
    graph_progress: ["node_id", "mastery", "updated_at"],
    bite_history: ["bite_id", "day", "lane", "feedback", "seen_at"],
    solo_days: ["lane", "day", "bites"],
    card_texts: ["card_id", "lang", "text", "reading", "notes", "audio_ref"],
  };

  try {
    const imported = storage.transaction(() => {
      const counts: Record<string, number> = {};
      const tableRecord = tables as Record<string, unknown>;
      const cardIds = planCards(storage, tableRecord);
      for (const table of EXPORT_TABLES) {
        if (!Object.prototype.hasOwnProperty.call(tableRecord, table)) continue;
        const rows = tableRecord[table];
        if (rows === undefined) continue;
        if (!Array.isArray(rows)) throw new Error("Expected array for table");
        if (rows.length > MAX_IMPORT_ROWS * (table === "card_texts" ? languageIds.length : 1)) throw new Error("Too many rows");
        for (const row of rows) {
          if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Invalid row");
          const rec = row as Record<string, unknown>;
          if (table === "course_progress") validateCourseProgressRow(rec);
          const cols = allowedColumns[table].filter((col) => rec[col] !== undefined);
          if (cols.length === 0) throw new Error("Invalid row");
          const values: SqlValue[] = cols.map((col) => {
            const val = col === "card_id" || (table === "ear_cards" && col === "id") ? (cardIds.get(rec[col]) ?? rec[col]) : rec[col];
            if (val === null) return null;
            if (typeof val === "string") {
              return table === "course_progress" && (col === "lesson_id" || col === "course_id")
                ? val.trim()
                : val;
            }
            if (typeof val === "number" && Number.isFinite(val)) return val;
            throw new Error("Invalid column value");
          });
          const key = UPSERT_KEYS[table];
          const upsert = key && `ON CONFLICT (${key}) DO UPDATE SET ${cols.map((col) => `${col} = excluded.${col}`).join(", ")}`;
          storage.query(
            `INSERT ${key ? "" : "OR REPLACE "}INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ${upsert ?? ""}`,
            ...values,
          );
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
