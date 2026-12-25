import { z } from "zod";
import { defaultDisplayOpts, defaultUserPrefs } from "../contracts/defaults.ts";
import { lexKeyOf, MediaRef, Slug } from "../contracts/watch.ts";
import {
  KnownWord,
  KnownWordInput,
  SavedLine,
  SavedWord,
  SavedWordPatch,
  SaveLineInput,
  SaveWordInput,
  UserPrefs,
  UserPrefsPatch,
} from "../contracts/words.ts";
import { KNOWN_REPS, scheduleFsrs } from "../fsrs";
import { ApiError, ReviewInput } from "../schemas";
import { json, type SproutStorage, type SqlRow } from "../storage";
import { parseBody, type RouteHandler } from "./context";

interface UserPrefsRow extends SqlRow {
  strictness: string;
  heritage_tolerance: number;
  reading_mode: string;
  display_opts: string;
  voice_ref: string | null;
  audience_preset: string | null;
  onboarding_completed: number;
  focus_node_ids: string;
  avatar_id: string | null;
  journey_marks: string;
  updated_at: string;
}

function parseJson<T>(schema: z.ZodType<T>, raw: string | null, fallback: T): T {
  if (raw === null) return fallback;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : fallback;
  } catch {
    return fallback;
  }
}

export function readUserPrefs(storage: SproutStorage): UserPrefs {
  const row = storage.query<UserPrefsRow>("SELECT * FROM user_prefs WHERE id = 1")[0];
  if (!row) return defaultUserPrefs;
  const { shape } = UserPrefs;
  return {
    strictness: shape.strictness.catch(defaultUserPrefs.strictness).parse(row.strictness),
    heritage_tolerance: row.heritage_tolerance === 1,
    reading_mode: shape.reading_mode.catch(defaultUserPrefs.reading_mode).parse(row.reading_mode),
    display_opts: { ...defaultDisplayOpts, ...parseJson(shape.display_opts.partial(), row.display_opts, {}) },
    voice_ref: parseJson(shape.voice_ref, row.voice_ref, null),
    audience_preset: shape.audience_preset.catch(null).parse(row.audience_preset),
    onboarding_completed: row.onboarding_completed === 1,
    focus_node_ids: parseJson(shape.focus_node_ids, row.focus_node_ids, []),
    avatar_id: shape.avatar_id.catch(null).parse(row.avatar_id),
    journey_marks: parseJson(shape.journey_marks, row.journey_marks, {}),
    updated_at: row.updated_at,
  };
}

export function writeUserPrefs(storage: SproutStorage, patch: UserPrefsPatch, now: number): UserPrefs {
  const current = readUserPrefs(storage);
  const next = {
    ...current,
    ...patch,
    display_opts: { ...current.display_opts, ...patch.display_opts },
    updated_at: new Date(now).toISOString(),
  };
  storage.query(
    `INSERT OR REPLACE INTO user_prefs (
      id, strictness, heritage_tolerance, reading_mode, display_opts, voice_ref,
      audience_preset, onboarding_completed, focus_node_ids, avatar_id, journey_marks, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    next.strictness,
    next.heritage_tolerance ? 1 : 0,
    next.reading_mode,
    JSON.stringify(next.display_opts),
    next.voice_ref ? JSON.stringify(next.voice_ref) : null,
    next.audience_preset,
    next.onboarding_completed ? 1 : 0,
    JSON.stringify(next.focus_node_ids),
    next.avatar_id,
    JSON.stringify(next.journey_marks),
    next.updated_at,
  );
  return next;
}

type SavedWordRow = Omit<SavedWord, "clip_audio_ref"> & { clip_audio_ref: string | null } & SqlRow;
type SavedLineRow = Omit<SavedLine, "clip_audio_ref"> & { clip_audio_ref: string | null } & SqlRow;
type KnownRow = KnownWord & SqlRow;
type WordKey = Pick<KnownWord, "lane" | "word" | "reading">;

interface CardRow extends SqlRow {
  id: string;
  stability: number;
  difficulty: number;
  reps: number;
  lapses: number;
}

function withAudioRef<T extends { clip_audio_ref: string | null }>(row: T) {
  return { ...row, clip_audio_ref: parseJson(MediaRef.nullable(), row.clip_audio_ref, null) };
}

const audioJson = (ref: MediaRef | null) => (ref ? JSON.stringify(ref) : null);

function findSavedWord(storage: SproutStorage, { lane, word, reading }: WordKey): SavedWordRow | undefined {
  return storage.query<SavedWordRow>(
    "SELECT * FROM saved_words WHERE lane = ? AND word = ? AND reading = ?",
    lane,
    word,
    reading,
  )[0];
}

function savedWordById(storage: SproutStorage, cardId: string): SavedWordRow | undefined {
  return storage.query<SavedWordRow>("SELECT * FROM saved_words WHERE card_id = ?", cardId)[0];
}

function forgetKnown(storage: SproutStorage, { lane, word, reading }: WordKey, source?: KnownWord["source"]): void {
  storage.query(
    `DELETE FROM known_words WHERE lane = ? AND word = ? AND reading = ?${source ? " AND source = ?" : ""}`,
    lane,
    word,
    reading,
    ...(source ? [source] : []),
  );
}

function listWords(storage: SproutStorage) {
  return {
    words: storage.query<SavedWordRow>("SELECT * FROM saved_words ORDER BY created_at DESC").map(withAudioRef),
    known: storage.query<KnownRow>("SELECT * FROM known_words ORDER BY known_at DESC"),
    lines: storage.query<SavedLineRow>("SELECT * FROM saved_lines ORDER BY created_at DESC").map(withAudioRef),
  };
}

function saveWord(storage: SproutStorage, input: z.infer<typeof SaveWordInput>, now: number): Response {
  return storage.transaction(() => {
    const existing = findSavedWord(storage, input);
    if (existing) {
      if (existing.clip_audio_ref === null && input.clip_audio_ref) {
        storage.query(
          `UPDATE saved_words SET clip_id = ?, line_id = ?, word_id = ?, line_text = ?, line_english = ?, clip_audio_ref = ?
           WHERE card_id = ?`,
          input.clip_id,
          input.line_id,
          input.word_id,
          input.line_text,
          input.line_english,
          audioJson(input.clip_audio_ref),
          existing.card_id,
        );
      }
      return json(withAudioRef(savedWordById(storage, existing.card_id)!));
    }

    const createdAt = new Date(now).toISOString();
    const sourceId = lexKeyOf(input);
    const orphan = storage.query<{ id: string }>(
      "SELECT id FROM ear_cards WHERE source_kind = 'watch' AND source_id = ?",
      sourceId,
    )[0];
    const cardId = orphan?.id ?? crypto.randomUUID();
    const canto = input.lane === "cantonese";
    if (!orphan) {
      storage.query(
        `INSERT INTO ear_cards (
          id, source_kind, source_id, pack_id, canto_trad, canto_jyutping,
          mando_trad, mando_pinyin, english, bridge_note, stability, difficulty,
          reps, lapses, due_at, last_reviewed_at, created_at
        ) VALUES (?, 'watch', ?, '', ?, ?, ?, ?, ?, '', 1.0, 5.0, 0, 0, ?, NULL, ?)`,
        cardId,
        sourceId,
        canto ? input.word : "",
        canto ? input.reading : "",
        canto ? "" : input.word,
        canto ? "" : input.reading,
        input.english,
        now,
        createdAt,
      );
    }
    storage.query(
      `INSERT INTO saved_words (
        card_id, lane, word, reading, clip_id, line_id, word_id, line_text, line_english,
        clip_audio_ref, memory_trick, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      cardId,
      input.lane,
      input.word,
      input.reading,
      input.clip_id,
      input.line_id,
      input.word_id,
      input.line_text,
      input.line_english,
      audioJson(input.clip_audio_ref),
      input.memory_trick,
      createdAt,
    );
    forgetKnown(storage, input);
    return json(withAudioRef(savedWordById(storage, cardId)!), 201);
  });
}

export function reviewWord(storage: SproutStorage, input: z.infer<typeof ReviewInput>, now: number) {
  const { card_id: cardId, rating, hint, mode } = input;
  return storage.transaction(() => {
    const card = storage.query<CardRow>("SELECT * FROM ear_cards WHERE id = ?", cardId)[0];
    if (!card) throw new ApiError(404, "Card not found");
    const next = scheduleFsrs(card, rating, now, { hint });
    const reviewedAt = new Date(now).toISOString();
    storage.query(
      "UPDATE ear_cards SET stability = ?, difficulty = ?, reps = ?, lapses = ?, due_at = ?, last_reviewed_at = ? WHERE id = ?",
      next.stability,
      next.difficulty,
      next.reps,
      next.lapses,
      next.due_at,
      reviewedAt,
      cardId,
    );
    storage.query(
      "INSERT INTO review_logs (id, card_id, rating, reviewed_at, hint, mode) VALUES (?, ?, ?, ?, ?, ?)",
      crypto.randomUUID(),
      cardId,
      rating,
      reviewedAt,
      hint ? 1 : 0,
      mode,
    );

    const saved = savedWordById(storage, cardId);
    if (saved && rating === 1) forgetKnown(storage, saved, "review");
    else if (saved && next.reps >= KNOWN_REPS) {
      storage.query(
        "INSERT OR IGNORE INTO known_words (lane, word, reading, source, known_at) VALUES (?, ?, ?, 'review', ?)",
        saved.lane,
        saved.word,
        saved.reading,
        reviewedAt,
      );
    }
    return {
      card: storage.query("SELECT * FROM ear_cards WHERE id = ?", cardId)[0],
      interval_days: next.interval_days,
    };
  });
}

function setKnown(storage: SproutStorage, input: KnownWordInput, now: number): KnownWord | null {
  if (!input.known) {
    forgetKnown(storage, input);
    const saved = findSavedWord(storage, input);
    if (saved) storage.query("UPDATE ear_cards SET due_at = ? WHERE id = ?", now, saved.card_id);
    return null;
  }
  storage.query(
    `INSERT INTO known_words (lane, word, reading, source, known_at) VALUES (?, ?, ?, 'tap', ?)
     ON CONFLICT(lane, word, reading) DO UPDATE SET source = 'tap'`,
    input.lane,
    input.word,
    input.reading,
    new Date(now).toISOString(),
  );
  return storage.query<KnownRow>(
    "SELECT * FROM known_words WHERE lane = ? AND word = ? AND reading = ?",
    input.lane,
    input.word,
    input.reading,
  )[0];
}

function saveLine(storage: SproutStorage, input: SaveLineInput, now: number) {
  storage.query(
    `INSERT INTO saved_lines (clip_id, line_id, lane, text, english, clip_audio_ref, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(clip_id, line_id) DO UPDATE SET
       lane = excluded.lane, text = excluded.text, english = excluded.english,
       clip_audio_ref = excluded.clip_audio_ref`,
    input.clip_id,
    input.line_id,
    input.lane,
    input.text,
    input.english,
    audioJson(input.clip_audio_ref),
    new Date(now).toISOString(),
  );
  return withAudioRef(
    storage.query<SavedLineRow>(
      "SELECT * FROM saved_lines WHERE clip_id = ? AND line_id = ?",
      input.clip_id,
      input.line_id,
    )[0],
  );
}

const WordRef = KnownWord.pick({ lane: true, word: true, reading: true });

export const wordsRoutes: RouteHandler = async ({ request, path, method, storage, now }) => {
  if (path === "/api/sprout/user-prefs") {
    if (method === "GET") return json(readUserPrefs(storage));
    if (method === "PATCH") return json(writeUserPrefs(storage, await parseBody(request, UserPrefsPatch), now()));
    return null;
  }

  if (path === "/api/sprout/words" && method === "GET") return json(listWords(storage));
  if ((path === "/api/sprout/words" || path === "/api/sprout/words/save") && method === "POST") {
    return saveWord(storage, await parseBody(request, SaveWordInput), now());
  }
  if (path === "/api/sprout/words/review" && method === "POST") {
    return json(reviewWord(storage, await parseBody(request, ReviewInput), now()));
  }

  if (path === "/api/sprout/known-words" || path === "/api/sprout/words/known") {
    if (method === "PUT") {
      return json({ known: setKnown(storage, await parseBody(request, KnownWordInput), now()) });
    }
    if (method === "DELETE") {
      return json({ known: setKnown(storage, { ...(await parseBody(request, WordRef)), known: false }, now()) });
    }
    return null;
  }

  if ((path === "/api/sprout/saved-lines" || path === "/api/sprout/lines/save") && method === "POST") {
    return json(saveLine(storage, await parseBody(request, SaveLineInput), now()));
  }
  const line = path.match(/^\/api\/sprout\/saved-lines\/([^/]+)\/([^/]+)$/);
  if (line && method === "DELETE") {
    const [clipId, lineId] = [Slug.safeParse(line[1]), Slug.safeParse(line[2])];
    if (!clipId.success || !lineId.success) throw new ApiError(404, "Saved sentence not found");
    const deleted = storage.query(
      "DELETE FROM saved_lines WHERE clip_id = ? AND line_id = ? RETURNING clip_id",
      clipId.data,
      lineId.data,
    );
    return json({ deleted: deleted.length > 0 });
  }

  const word = path.match(/^\/api\/sprout\/words\/([^/]+)$/);
  if (word && method === "PATCH") {
    const { memory_trick } = await parseBody(request, SavedWordPatch);
    storage.query("UPDATE saved_words SET memory_trick = ? WHERE card_id = ?", memory_trick, word[1]);
    const saved = savedWordById(storage, word[1]);
    if (!saved) throw new ApiError(404, "Saved word not found");
    return json(withAudioRef(saved));
  }
  return null;
};
