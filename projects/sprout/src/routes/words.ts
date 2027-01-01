import type { z } from "zod";
import { insertCard, readCards } from "../cards";
import { defaultDisplayOpts, defaultUserPrefs } from "../contracts/defaults.ts";
import { currentNodeId } from "../contracts/graph.ts";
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
import { columnsOf, json, type SproutStorage, type SqlRow } from "../storage";
import { parseBody, parseJson, type RouteHandler } from "./context";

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

export function readUserPrefs(storage: SproutStorage, userId: string): UserPrefs {
  const row = storage.query<UserPrefsRow>("SELECT * FROM user_prefs WHERE user_id = ?", userId)[0];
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
    focus_node_ids: [...new Set(parseJson(shape.focus_node_ids, row.focus_node_ids, []).map(currentNodeId))],
    avatar_id: shape.avatar_id.catch(null).parse(row.avatar_id),
    journey_marks: parseJson(shape.journey_marks, row.journey_marks, {}),
    updated_at: row.updated_at,
  };
}

export function writeUserPrefs(storage: SproutStorage, userId: string, patch: UserPrefsPatch, now: number): UserPrefs {
  const current = readUserPrefs(storage, userId);
  const next = {
    ...current,
    ...patch,
    display_opts: { ...current.display_opts, ...patch.display_opts },
    updated_at: new Date(now).toISOString(),
  };
  storage.query(
    `INSERT OR REPLACE INTO user_prefs (
      user_id, strictness, heritage_tolerance, reading_mode, display_opts, voice_ref,
      audience_preset, onboarding_completed, focus_node_ids, avatar_id, journey_marks, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    userId,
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

function findSavedWord(storage: SproutStorage, userId: string, { lane, word, reading }: WordKey): SavedWordRow | undefined {
  return storage.query<SavedWordRow>(
    `SELECT ${columnsOf("saved_words")} FROM saved_words WHERE user_id = ? AND lane = ? AND word = ? AND reading = ?`,
    userId,
    lane,
    word,
    reading,
  )[0];
}

function savedWordById(storage: SproutStorage, userId: string, cardId: string): SavedWordRow | undefined {
  return storage.query<SavedWordRow>(
    `SELECT ${columnsOf("saved_words")} FROM saved_words WHERE user_id = ? AND card_id = ?`, userId, cardId,
  )[0];
}

function forgetKnown(storage: SproutStorage, userId: string, { lane, word, reading }: WordKey, source?: KnownWord["source"]): void {
  storage.query(
    `DELETE FROM known_words WHERE user_id = ? AND lane = ? AND word = ? AND reading = ?${source ? " AND source = ?" : ""}`,
    userId,
    lane,
    word,
    reading,
    ...(source ? [source] : []),
  );
}

function listWords(storage: SproutStorage, userId: string) {
  return {
    words: storage.query<SavedWordRow>(`SELECT ${columnsOf("saved_words")} FROM saved_words WHERE user_id = ? ORDER BY created_at DESC`, userId).map(withAudioRef),
    known: storage.query<KnownRow>(`SELECT ${columnsOf("known_words")} FROM known_words WHERE user_id = ? ORDER BY known_at DESC`, userId),
    lines: storage.query<SavedLineRow>(`SELECT ${columnsOf("saved_lines")} FROM saved_lines WHERE user_id = ? ORDER BY created_at DESC`, userId).map(withAudioRef),
  };
}

function saveWord(storage: SproutStorage, userId: string, input: z.infer<typeof SaveWordInput>, now: number): Response {
  return storage.transaction(() => {
    const existing = findSavedWord(storage, userId, input);
    if (existing) {
      if (existing.clip_audio_ref === null && input.clip_audio_ref) {
        storage.query(
          `UPDATE saved_words SET clip_id = ?, line_id = ?, word_id = ?, line_text = ?, line_english = ?, clip_audio_ref = ?
           WHERE user_id = ? AND card_id = ?`,
          input.clip_id,
          input.line_id,
          input.word_id,
          input.line_text,
          input.line_english,
          audioJson(input.clip_audio_ref),
          userId,
          existing.card_id,
        );
      }
      return json(withAudioRef(savedWordById(storage, userId, existing.card_id)!));
    }

    const createdAt = new Date(now).toISOString();
    const sourceId = lexKeyOf(input);
    const orphan = storage.query<{ id: string }>(
      "SELECT id FROM ear_cards WHERE user_id = ? AND source_kind = 'watch' AND source_id = ? AND source_id != ''",
      userId,
      sourceId,
    )[0];
    const cardId = orphan?.id ?? insertCard(storage, userId, {
      source_kind: "watch", source_id: sourceId, texts: { [input.lane]: { text: input.word, reading: input.reading } }, english: input.english,
    }, now);
    storage.query(
      `INSERT INTO saved_words (
        user_id, card_id, lane, word, reading, clip_id, line_id, word_id, line_text, line_english,
        clip_audio_ref, memory_trick, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      userId,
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
    forgetKnown(storage, userId, input);
    return json(withAudioRef(savedWordById(storage, userId, cardId)!), 201);
  });
}

export function reviewWord(storage: SproutStorage, userId: string, input: z.infer<typeof ReviewInput>, now: number) {
  const { card_id: cardId, rating, hint, mode } = input;
  return storage.transaction(() => {
    const card = storage.query<CardRow>("SELECT * FROM ear_cards WHERE user_id = ? AND id = ?", userId, cardId)[0];
    if (!card) throw new ApiError(404, "Card not found");
    const next = scheduleFsrs(card, rating, now, { hint });
    const reviewedAt = new Date(now).toISOString();
    storage.query(
      "UPDATE ear_cards SET stability = ?, difficulty = ?, reps = ?, lapses = ?, due_at = ?, last_reviewed_at = ? WHERE user_id = ? AND id = ?",
      next.stability,
      next.difficulty,
      next.reps,
      next.lapses,
      next.due_at,
      reviewedAt,
      userId,
      cardId,
    );
    storage.query(
      "INSERT INTO review_logs (user_id, id, card_id, rating, reviewed_at, hint, mode) VALUES (?, ?, ?, ?, ?, ?, ?)",
      userId,
      crypto.randomUUID(),
      cardId,
      rating,
      reviewedAt,
      hint ? 1 : 0,
      mode,
    );

    const saved = savedWordById(storage, userId, cardId);
    if (saved && rating === 1) forgetKnown(storage, userId, saved, "review");
    else if (saved && next.reps >= KNOWN_REPS) {
      storage.query(
        "INSERT OR IGNORE INTO known_words (user_id, lane, word, reading, source, known_at) VALUES (?, ?, ?, ?, 'review', ?)",
        userId,
        saved.lane,
        saved.word,
        saved.reading,
        reviewedAt,
      );
    }
    return {
      card: readCards(storage, userId, "AND id = ?", cardId)[0],
      interval_days: next.interval_days,
    };
  });
}

function setKnown(storage: SproutStorage, userId: string, input: KnownWordInput, now: number): KnownWord | null {
  if (!input.known) {
    forgetKnown(storage, userId, input);
    const saved = findSavedWord(storage, userId, input);
    if (saved) storage.query("UPDATE ear_cards SET due_at = ? WHERE user_id = ? AND id = ?", now, userId, saved.card_id);
    return null;
  }
  storage.query(
    `INSERT INTO known_words (user_id, lane, word, reading, source, known_at) VALUES (?, ?, ?, ?, 'tap', ?)
     ON CONFLICT(user_id, lane, word, reading) DO UPDATE SET source = 'tap'`,
    userId,
    input.lane,
    input.word,
    input.reading,
    new Date(now).toISOString(),
  );
  return storage.query<KnownRow>(
    `SELECT ${columnsOf("known_words")} FROM known_words WHERE user_id = ? AND lane = ? AND word = ? AND reading = ?`,
    userId,
    input.lane,
    input.word,
    input.reading,
  )[0];
}

function saveLine(storage: SproutStorage, userId: string, input: SaveLineInput, now: number) {
  storage.query(
    `INSERT INTO saved_lines (user_id, clip_id, line_id, lane, text, english, clip_audio_ref, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, clip_id, line_id) DO UPDATE SET
       lane = excluded.lane, text = excluded.text, english = excluded.english,
       clip_audio_ref = excluded.clip_audio_ref`,
    userId,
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
      `SELECT ${columnsOf("saved_lines")} FROM saved_lines WHERE user_id = ? AND clip_id = ? AND line_id = ?`,
      userId,
      input.clip_id,
      input.line_id,
    )[0],
  );
}

const WordRef = KnownWord.pick({ lane: true, word: true, reading: true });

export const wordsRoutes: RouteHandler = async ({ request, path, method, userId, storage, now }) => {
  if (path === "/api/sprout/user-prefs") {
    if (method === "GET") return json(readUserPrefs(storage, userId));
    if (method === "PATCH") return json(writeUserPrefs(storage, userId, await parseBody(request, UserPrefsPatch), now()));
    return null;
  }

  if (path === "/api/sprout/words" && method === "GET") return json(listWords(storage, userId));
  if ((path === "/api/sprout/words" || path === "/api/sprout/words/save") && method === "POST") {
    return saveWord(storage, userId, await parseBody(request, SaveWordInput), now());
  }
  if (path === "/api/sprout/words/review" && method === "POST") {
    return json(reviewWord(storage, userId, await parseBody(request, ReviewInput), now()));
  }

  if (path === "/api/sprout/known-words" || path === "/api/sprout/words/known") {
    if (method === "PUT") {
      return json({ known: setKnown(storage, userId, await parseBody(request, KnownWordInput), now()) });
    }
    if (method === "DELETE") {
      return json({ known: setKnown(storage, userId, { ...(await parseBody(request, WordRef)), known: false }, now()) });
    }
    return null;
  }

  if ((path === "/api/sprout/saved-lines" || path === "/api/sprout/lines/save") && method === "POST") {
    return json(saveLine(storage, userId, await parseBody(request, SaveLineInput), now()));
  }
  const line = path.match(/^\/api\/sprout\/saved-lines\/([^/]+)\/([^/]+)$/);
  if (line && method === "DELETE") {
    const [clipId, lineId] = [Slug.safeParse(line[1]), Slug.safeParse(line[2])];
    if (!clipId.success || !lineId.success) throw new ApiError(404, "Saved sentence not found");
    const deleted = storage.query(
      "DELETE FROM saved_lines WHERE user_id = ? AND clip_id = ? AND line_id = ? RETURNING clip_id",
      userId,
      clipId.data,
      lineId.data,
    );
    return json({ deleted: deleted.length > 0 });
  }

  const word = path.match(/^\/api\/sprout\/words\/([^/]+)$/);
  if (word && method === "PATCH") {
    const { memory_trick } = await parseBody(request, SavedWordPatch);
    storage.query("UPDATE saved_words SET memory_trick = ? WHERE user_id = ? AND card_id = ?", memory_trick, userId, word[1]);
    const saved = savedWordById(storage, userId, word[1]);
    if (!saved) throw new ApiError(404, "Saved word not found");
    return json(withAudioRef(saved));
  }
  return null;
};
