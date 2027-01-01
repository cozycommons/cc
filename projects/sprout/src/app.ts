import type { z } from "zod";
import { bundledTexts, insertCard, readCards, type EarCard } from "./cards";
import openBankData from "./data/open-bank.json";
import phrasePacksData from "./data/phrase-packs.json";
import { errorResponse } from "./failures";
import { bundledText, cardTexts, DEFAULT_LANGUAGE, getLanguage, hasStarterContent, isSupportedLanguage, usesScript } from "./languages.ts";
import { parseBody, type OpenTables, type RouteContext } from "./routes/context";
import { biteRoutes, recentBites } from "./routes/bites";
import { graphRoutes } from "./routes/graph";
import { applyBands, describeLevels, levelRoutes, readLevels } from "./routes/levels";
import { refuseTestReset, resetLearner, testResetPath } from "./testReset";
import { tableRoutes } from "./routes/table";
import { readUserPrefs, reviewWord, wordsRoutes } from "./routes/words";
import {
  ApiError,
  CardCreateInput,
  CorpusIngestInput,
  CourseProgressInput,
  LevelSetInput,
  PackImportInput,
  PrefsPatch,
  ReviewInput,
  TutorSessionInput,
  type LaneType,
} from "./schemas";
import { columnsOf, json, migrationRequest, type LearnerTable, type SproutStorage, type SqlRow } from "./storage";

interface PrefsRow extends SqlRow {
  primary_lane: string;
  bridge_visible: number;
  script_mode: string;
  local_plugin_url: string;
  updated_at: string;
}

interface LevelRow extends SqlRow {
  lane: string;
  ear_band: number;
  tone_score: number;
  read_band: number;
  speak_band: number;
  summary: string;
  updated_at: string;
}

export interface EarCardRow extends SqlRow {
  id: string;
  source_kind: string;
  source_id: string;
  pack_id: string;
  canto_trad: string;
  canto_jyutping: string;
  mando_trad: string;
  mando_pinyin: string;
  english: string;
  bridge_note: string;
  stability: number;
  difficulty: number;
  reps: number;
  lapses: number;
  due_at: number;
  last_reviewed_at: string | null;
  created_at: string;
}

interface CorpusRow extends SqlRow {
  id: string;
  language: string;
  text: string;
  reading: string;
  english: string;
  source_label: string;
  notes: string;
  tags: string;
  created_at: string;
}

interface TutorSessionSummary extends SqlRow {
  id: string;
  lane: string;
  title: string;
  extracted_count: number;
  created_at: string;
}

interface TutorSessionRow extends TutorSessionSummary {
  raw_notes: string;
}

const featureRoutes = [wordsRoutes, tableRoutes, graphRoutes, biteRoutes, levelRoutes];

const BOOT_CARDS = 40;
const MAX_STATE_CARDS = 60;
const BOOT_CARD_BYTES = 16_000;
const CARD_PAGE = 200;
// No searched column holds more than 500 characters. SQLite's LIKE fails on patterns over 50 bytes, so search uses instr.
const MAX_QUERY_LENGTH = 500;
const DUE = `AND due_at <= ? AND NOT EXISTS (
  SELECT 1 FROM saved_words JOIN known_words USING (user_id, lane, word, reading)
  WHERE saved_words.user_id = ear_cards.user_id AND saved_words.card_id = ear_cards.id AND known_words.source = 'tap'
)`;

function safeDecodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ApiError(400, "Invalid path identifier");
  }
}

function formatBridgeNotes(notes: unknown, fallback = ""): string {
  if (!Array.isArray(notes) || notes.length === 0) return fallback;
  const parts = notes
    .map((entry) => {
      if (typeof entry === "string") return entry.trim();
      if (entry && typeof entry === "object" && "note" in entry && typeof entry.note === "string") {
        return entry.note.trim();
      }
      return "";
    })
    .filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : fallback;
}

function extractLines(raw: string, lane: LaneType): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const clean = line
      .replace(/^\s*(?:[-*•>]+\s*|\d+[.)]\s+)/, "")
      .replace(/\*\*/g, "")
      .trim();
    if (clean.length < 2 || clean.length > 220 || !usesScript(lane, clean)) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
    if (out.length >= 60) break;
  }
  return out;
}

/** One request from one learner. Everything it reads or writes belongs to `userId`, or to a table where they sit. */
export class SproutApp {
  constructor(
    private readonly storage: SproutStorage,
    private readonly userId: string,
    private readonly now: () => number = Date.now,
    private readonly options: { migrationToken?: string; openTables?: OpenTables } = {},
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path.startsWith("/_admin/")) {
        return await migrationRequest(request, path, this.storage, this.userId, this.options.migrationToken);
      }
      return await this.dispatch(request, url, path);
    } catch (error) {
      return errorResponse(error, request);
    }
  }

  private async dispatch(request: Request, url: URL, path: string): Promise<Response> {
    const method = request.method;

    if (method === "GET" && path === "/api/sprout/health") {
      return json({
        status: "ok",
        app: "sprout",
        user_id: this.userId,
        role: request.headers.get("X-Commons-App-Role") ?? "member",
      });
    }

    if (method === "GET" && path === "/api/sprout/state") {
      return json({ user_id: this.userId, user_prefs: readUserPrefs(this.storage, this.userId), ...this.getState(url.searchParams.get("cards")) });
    }

    if (method === "PATCH" && path === "/api/sprout/prefs") {
      const patch = await parseBody(request, PrefsPatch);
      return json(this.updatePrefs(patch));
    }

    if (method === "GET" && path === "/api/sprout/open-bank") {
      const { version, license, minimal_pairs, learn_shelf } = openBankData;
      return json({ version, license, minimal_pairs, learn_shelf });
    }

    if (method === "GET" && path === "/api/sprout/phrase-packs") {
      const level = url.searchParams.get("level");
      return json(this.getPhrasePacks(level));
    }

    if (method === "POST" && path === "/api/sprout/phrase-packs/import") {
      const input = await parseBody(request, PackImportInput);
      return json(this.importPhrasePack(input.pack_id, input.item_id));
    }

    if (method === "GET" && path === "/api/sprout/cards") {
      return json(this.listCards(url.searchParams.get("after") ?? ""));
    }

    if (method === "POST" && path === "/api/sprout/cards") {
      const input = await parseBody(request, CardCreateInput);
      return json(this.createCard(input), 201);
    }

    const cardMatch = path.match(/^\/api\/sprout\/cards\/([^/]+)$/);
    if (method === "DELETE" && cardMatch) {
      return json(this.deleteCard(safeDecodeParam(cardMatch[1])));
    }

    if (method === "POST" && path === "/api/sprout/review") {
      const input = await parseBody(request, ReviewInput);
      return json(reviewWord(this.storage, this.userId, input, this.now()));
    }

    if (method === "POST" && path === "/api/sprout/level-set") {
      const input = await parseBody(request, LevelSetInput);
      return json(this.saveLevelSet(input));
    }

    if (method === "GET" && path === "/api/sprout/corpus") {
      const q = (url.searchParams.get("q") ?? "").trim().slice(0, MAX_QUERY_LENGTH);
      const langParam = url.searchParams.get("language");
      const language = isSupportedLanguage(langParam) ? langParam : undefined;
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 60) || 60));
      const includeOpen = url.searchParams.get("include_open") === "1";
      return json(this.searchCorpus(q, language, limit, includeOpen));
    }

    if (method === "POST" && path === "/api/sprout/corpus/ingest") {
      const input = await parseBody(request, CorpusIngestInput);
      return json(this.ingestCorpus(input));
    }

    const corpusMatch = path.match(/^\/api\/sprout\/corpus\/([^/]+)$/);
    if (method === "DELETE" && corpusMatch) {
      return json(this.deleteCorpusItem(safeDecodeParam(corpusMatch[1])));
    }

    if (method === "POST" && path === "/api/sprout/tutor") {
      const input = await parseBody(request, TutorSessionInput);
      return json(this.saveTutorSession(input), 201);
    }

    if (method === "GET" && path === "/api/sprout/brief") {
      return json(this.buildTutorBrief());
    }

    if (method === "POST" && path === "/api/sprout/course-progress") {
      const input = await parseBody(request, CourseProgressInput);
      return json(this.setCourseProgress(input));
    }

    if (path === testResetPath) {
      const refusal = refuseTestReset(request);
      if (refusal) return refusal;
      resetLearner(this.storage, this.userId, this.now());
      return json({ reset: true });
    }

    const context: RouteContext = {
      request,
      url,
      path,
      method,
      userId: this.userId,
      storage: this.storage,
      openTables: this.options.openTables ?? { one: async () => {}, pending: async () => {} },
      now: this.now,
    };
    for (const handle of featureRoutes) {
      const response = await handle(context);
      if (response) return response;
    }

    return json({ detail: "Not Found" }, 404);
  }

  private ensurePrefs(): PrefsRow {
    const existing = this.storage.query<PrefsRow>("SELECT * FROM learner_prefs WHERE user_id = ?", this.userId);
    if (existing.length > 0) return existing[0];
    const nowIso = new Date(this.now()).toISOString();
    this.storage.query(
      "INSERT INTO learner_prefs (user_id, primary_lane, bridge_visible, script_mode, local_plugin_url, updated_at) VALUES (?, ?, 1, 'traditional', '', ?)",
      this.userId,
      DEFAULT_LANGUAGE,
      nowIso,
    );
    return this.storage.query<PrefsRow>("SELECT * FROM learner_prefs WHERE user_id = ?", this.userId)[0];
  }

  private formatPrefs(row: PrefsRow) {
    return {
      primary_lane: isSupportedLanguage(row.primary_lane) && hasStarterContent(row.primary_lane) ? row.primary_lane : DEFAULT_LANGUAGE,
      bridge_visible: Boolean(row.bridge_visible),
      script_mode: row.script_mode,
      local_plugin_url: row.local_plugin_url,
      updated_at: row.updated_at,
    };
  }

  private count(table: LearnerTable, rest = "", ...bindings: number[]): number {
    return this.storage.query<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} WHERE user_id = ? ${rest}`, this.userId, ...bindings)[0]?.count ?? 0;
  }

  /** Boot gets a small, size-capped set. A caller that asks for `?cards=` gets that many, up to 60. */
  private firstCards(asked: string | null): EarCard[] {
    const limit = asked !== null && /^[1-9]\d{0,3}$/.test(asked) ? Math.min(Number(asked), MAX_STATE_CARDS) : null;
    const cards = readCards(this.storage, this.userId, "ORDER BY due_at ASC, created_at DESC, id LIMIT ?", limit ?? BOOT_CARDS);
    if (limit !== null) return cards;
    let bytes = 0;
    return cards.filter((card) => (bytes += new TextEncoder().encode(JSON.stringify(card)).length) <= BOOT_CARD_BYTES);
  }

  private listCards(after: string) {
    const cards = readCards(this.storage, this.userId, "AND id > ? ORDER BY id LIMIT ?", after, CARD_PAGE + 1);
    const page = cards.slice(0, CARD_PAGE);
    return { cards: page, next: cards.length > CARD_PAGE ? page[page.length - 1].id : null };
  }

  private getState(cards: string | null = null) {
    const prefs = this.formatPrefs(this.ensurePrefs());
    const levels = this.storage.query<LevelRow>(`SELECT ${columnsOf("level_profiles")} FROM level_profiles WHERE user_id = ? ORDER BY lane`, this.userId);
    const levelProfiles: Record<string, LevelRow> = {};
    for (const row of levels) levelProfiles[row.lane] = row;

    const sessions = this.storage.query<TutorSessionSummary>(
      "SELECT id, lane, title, extracted_count, created_at FROM tutor_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 12",
      this.userId,
    );
    const completedLessons = this.storage
      .query<{ lesson_id: string }>(
        "SELECT lesson_id FROM course_progress WHERE user_id = ? ORDER BY completed_at ASC, lesson_id ASC",
        this.userId,
      )
      .map((row) => row.lesson_id);

    return {
      prefs,
      level_profiles: levelProfiles,
      levels: readLevels(this.storage, this.userId, levels),
      ear_cards: this.firstCards(cards),
      tutor_sessions: sessions,
      completed_lessons: completedLessons,
      recent_bites: recentBites(this.storage, this.userId),
      stats: {
        total_cards: this.count("ear_cards"),
        due_cards: this.count("ear_cards", DUE, this.now()),
        mastered_cards: this.count("ear_cards", "AND reps >= 2 AND stability >= 3"),
        total_reviews: this.count("review_logs"),
        personal_corpus_count: this.count("user_corpus"),
        open_phrase_packs: phrasePacksData.packs.length,
        completed_lessons: completedLessons.length,
      },
    };
  }

  private updatePrefs(patch: z.infer<typeof PrefsPatch>) {
    const current = this.ensurePrefs();
    const nowIso = new Date(this.now()).toISOString();
    const nextLane = patch.primary_lane ?? current.primary_lane;
    const nextBridge = patch.bridge_visible === undefined ? current.bridge_visible : patch.bridge_visible ? 1 : 0;
    const nextScript = patch.script_mode ?? current.script_mode;
    const nextPlugin = patch.local_plugin_url ?? current.local_plugin_url;

    this.storage.query(
      "UPDATE learner_prefs SET primary_lane = ?, bridge_visible = ?, script_mode = ?, local_plugin_url = ?, updated_at = ? WHERE user_id = ?",
      nextLane,
      nextBridge,
      nextScript,
      nextPlugin,
      nowIso,
      this.userId,
    );
    return this.formatPrefs(this.ensurePrefs());
  }

  private getPhrasePacks(levelFilter: string | null) {
    const savedRows = this.storage.query<{ source_id: string; pack_id: string; reps: number; stability: number }>(
      "SELECT source_id, pack_id, reps, stability FROM ear_cards WHERE user_id = ? AND source_kind = 'phrase-pack' AND source_id != ''",
      this.userId,
    );
    const savedBySource = new Map(savedRows.map((r) => [r.source_id, r]));

    const packs = phrasePacksData.packs
      .filter((pack) => !levelFilter || levelFilter === "ALL" || pack.level === levelFilter)
      .map((pack) => {
        let savedCount = 0;
        let masteredCount = 0;
        const items = pack.items.map((item) => {
          const card = savedBySource.get(item.id);
          const inReview = Boolean(card);
          const mastered = Boolean(card && card.reps >= 2 && card.stability >= 3);
          if (inReview) savedCount += 1;
          if (mastered) masteredCount += 1;
          return { ...item, in_review: inReview, mastered };
        });
        return {
          ...pack,
          items,
          saved_count: savedCount,
          mastered_count: masteredCount,
        };
      });

    return {
      version: phrasePacksData.version,
      license: phrasePacksData.license,
      portability: phrasePacksData.portability,
      packs,
    };
  }

  private importPhrasePack(packId: string, itemId?: string) {
    const pack = phrasePacksData.packs.find((p) => p.id === packId);
    if (!pack) throw new ApiError(404, "Phrase pack not found");
    const targets = itemId ? pack.items.filter((it) => it.id === itemId) : pack.items;
    if (targets.length === 0) throw new ApiError(404, "Phrase item not found in pack");

    const nowMs = this.now();

    return this.storage.transaction(() => {
      let inserted = 0;
      let skipped = 0;
      for (const item of targets) {
        const existing = this.storage.query<{ id: string }>(
          "SELECT id FROM ear_cards WHERE user_id = ? AND source_kind = 'phrase-pack' AND source_id = ? AND source_id != ''",
          this.userId,
          item.id,
        );
        const texts = bundledTexts(item);
        const note = formatBridgeNotes(item.bridge_notes, item.note || "");
        if (existing.length > 0) {
          this.storage.query(
            `UPDATE ear_cards SET canto_trad = ?, canto_jyutping = ?, mando_trad = ?, mando_pinyin = ?, english = ?, bridge_note = ?
             WHERE user_id = ? AND id = ?`,
            texts.cantonese?.text ?? "", texts.cantonese?.reading ?? "", texts.mandarin?.text ?? "", texts.mandarin?.reading ?? "",
            item.english, note, this.userId, existing[0].id,
          );
          skipped += 1;
          continue;
        }
        insertCard(this.storage, this.userId, {
          source_kind: "phrase-pack", source_id: item.id, pack_id: pack.id, texts,
          english: item.english, bridge_note: note,
        }, nowMs);
        inserted += 1;
      }
      return { pack_id: pack.id, inserted, skipped };
    });
  }

  private createCard(input: z.infer<typeof CardCreateInput>) {
    const { source_kind, source_id = "", pack_id, english, bridge_note } = input;
    const texts = { ...bundledTexts(input), ...input.texts };
    if (!Object.values(texts).some(({ text }) => text)) {
      throw new ApiError(422, "Provide at least canto_trad or mando_trad, or a language in texts");
    }
    if (source_id) {
      const existing = readCards(this.storage, this.userId, "AND source_kind = ? AND source_id = ? AND source_id != ''", source_kind, source_id);
      if (existing.length > 0) return existing[0];
    }
    const id = this.storage.transaction(() =>
      insertCard(this.storage, this.userId, { source_kind, source_id, pack_id, texts, english, bridge_note }, this.now()));
    return readCards(this.storage, this.userId, "AND id = ?", id)[0];
  }

  private deleteCard(cardId: string) {
    const existing = this.storage.query<{ id: string }>("SELECT id FROM ear_cards WHERE user_id = ? AND id = ?", this.userId, cardId);
    if (existing.length === 0) throw new ApiError(404, "Card not found");
    this.storage.transaction(() => {
      this.storage.query("DELETE FROM review_logs WHERE user_id = ? AND card_id = ?", this.userId, cardId);
      this.storage.query("DELETE FROM saved_words WHERE user_id = ? AND card_id = ?", this.userId, cardId);
      this.storage.query("DELETE FROM ear_cards WHERE user_id = ? AND id = ?", this.userId, cardId);
    });
    return { deleted: true, id: cardId };
  }

  private saveLevelSet(input: z.infer<typeof LevelSetInput>) {
    const nowIso = new Date(this.now()).toISOString();
    return this.storage.transaction(() => {
      applyBands(this.storage, this.userId, input, nowIso.slice(0, 10));
      return this.saveBands(input, nowIso);
    });
  }

  private saveBands(input: z.infer<typeof LevelSetInput>, nowIso: string) {
    this.storage.query(
      `INSERT INTO level_profiles (user_id, lane, ear_band, tone_score, read_band, speak_band, summary, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, lane) DO UPDATE SET
         ear_band = excluded.ear_band,
         tone_score = excluded.tone_score,
         read_band = excluded.read_band,
         speak_band = excluded.speak_band,
         summary = excluded.summary,
         updated_at = excluded.updated_at`,
      this.userId,
      input.lane,
      input.ear_band,
      Math.round(input.tone_score * 10) / 10,
      input.read_band,
      input.speak_band,
      input.summary,
      nowIso,
    );
    return this.storage.query<LevelRow>(
      `SELECT ${columnsOf("level_profiles")} FROM level_profiles WHERE user_id = ? AND lane = ?`, this.userId, input.lane,
    )[0];
  }

  private searchCorpus(query: string, language: LaneType | undefined, limit: number, includeOpen: boolean) {
    const clauses = ["user_id = ?"];
    const bindings = [this.userId];
    if (language) {
      clauses.push("language = ?");
      bindings.push(language);
    }
    if (query) {
      const columns = ["text", "reading", "english", "notes", "source_label"];
      clauses.push(`(${columns.map((column) => `instr(lower(${column}), lower(?)) > 0`).join(" OR ")})`);
      bindings.push(...columns.map(() => query));
    }
    const rows = this.storage.query<CorpusRow>(
      `SELECT ${columnsOf("user_corpus")} FROM user_corpus WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC LIMIT ?`,
      ...bindings,
      limit,
    );
    const items = rows.map((row) => ({
      ...row,
      tags: safeJsonArray(row.tags),
    }));

    const openMatches = includeOpen
      ? openBankData.bridge_pairs
          .filter((bp) => {
            if (!query) return true;
            const needle = query.toLowerCase();
            return [bp.english, ...cardTexts(bp).flatMap(({ text, reading }) => [text, reading])]
              .some((value) => value.toLowerCase().includes(needle));
          })
          .slice(0, 20)
      : [];

    return { items, total: items.length, open_matches: openMatches };
  }

  private ingestCorpus(input: z.infer<typeof CorpusIngestInput>) {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    return this.storage.transaction(() => {
      let inserted = 0;
      let duplicates = 0;
      let cardsAdded = 0;

      for (const item of input.items) {
        const existing = this.storage.query<{ id: string }>(
          "SELECT id FROM user_corpus WHERE user_id = ? AND language = ? AND text = ?",
          this.userId,
          item.language,
          item.text,
        );
        if (existing.length > 0) {
          duplicates += 1;
          continue;
        }
        const corpusId = crypto.randomUUID();
        this.storage.query(
          `INSERT INTO user_corpus (user_id, id, language, text, reading, english, source_label, notes, tags, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          this.userId,
          corpusId,
          item.language,
          item.text,
          item.reading,
          item.english,
          item.source_label,
          item.notes,
          JSON.stringify(item.tags),
          nowIso,
        );
        inserted += 1;

        if (input.add_to_review) {
          insertCard(this.storage, this.userId, {
            source_kind: "corpus", source_id: corpusId, texts: { [item.language]: { text: item.text, reading: item.reading } },
            english: item.english || item.text, bridge_note: item.notes,
          }, nowMs);
          cardsAdded += 1;
        }
      }

      return { inserted, duplicates, cards_added: cardsAdded };
    });
  }

  private deleteCorpusItem(id: string) {
    const existing = this.storage.query<{ id: string }>("SELECT id FROM user_corpus WHERE user_id = ? AND id = ?", this.userId, id);
    if (existing.length === 0) throw new ApiError(404, "Corpus item not found");
    this.storage.query("DELETE FROM user_corpus WHERE user_id = ? AND id = ?", this.userId, id);
    return { deleted: true, id };
  }

  private saveTutorSession(input: z.infer<typeof TutorSessionInput>) {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const extracted = input.ingest_lines ? extractLines(input.raw_notes, input.lane) : [];
    const sessionId = crypto.randomUUID();

    return this.storage.transaction(() => {
      this.storage.query(
        "INSERT INTO tutor_sessions (user_id, id, lane, title, raw_notes, extracted_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        this.userId,
        sessionId,
        input.lane,
        input.title,
        input.raw_notes,
        extracted.length,
        nowIso,
      );

      let ingested = 0;
      let cardsAdded = 0;
      for (const line of extracted) {
        const exists = this.storage.query<{ id: string }>(
          "SELECT id FROM user_corpus WHERE user_id = ? AND language = ? AND text = ?",
          this.userId,
          input.lane,
          line,
        );
        if (exists.length === 0) {
          const corpusId = crypto.randomUUID();
          this.storage.query(
            `INSERT INTO user_corpus (user_id, id, language, text, reading, english, source_label, notes, tags, created_at)
             VALUES (?, ?, ?, ?, '', '', ?, '', '["tutor"]', ?)`,
            this.userId,
            corpusId,
            input.lane,
            line,
            input.title.slice(0, 80),
            nowIso,
          );
          ingested += 1;

          if (input.add_to_review) {
            insertCard(this.storage, this.userId, {
              source_kind: "tutor", source_id: corpusId, texts: { [input.lane]: { text: line, reading: "" } }, english: `From ${input.title}`,
            }, nowMs);
            cardsAdded += 1;
          }
        }
      }

      const session = this.storage.query<TutorSessionRow>(
        `SELECT ${columnsOf("tutor_sessions")} FROM tutor_sessions WHERE user_id = ? AND id = ?`,
        this.userId,
        sessionId,
      )[0];
      return { session, extracted_lines: extracted.length, ingested, cards_added: cardsAdded };
    });
  }

  private setCourseProgress(input: z.infer<typeof CourseProgressInput>) {
    const nowIso = new Date(this.now()).toISOString();
    return this.storage.transaction(() => {
      if (input.completed) {
        this.storage.query(
          `INSERT INTO course_progress (user_id, lesson_id, course_id, completed_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(user_id, lesson_id) DO UPDATE SET
             course_id = excluded.course_id`,
          this.userId,
          input.lesson_id,
          input.course_id,
          nowIso,
        );
      } else {
        this.storage.query("DELETE FROM course_progress WHERE user_id = ? AND lesson_id = ?", this.userId, input.lesson_id);
      }
      const completedLessons = this.storage
        .query<{ lesson_id: string }>(
          "SELECT lesson_id FROM course_progress WHERE user_id = ? ORDER BY completed_at ASC, lesson_id ASC",
          this.userId,
        )
        .map((row) => row.lesson_id);
      return {
        lesson_id: input.lesson_id,
        course_id: input.course_id,
        completed: input.completed,
        completed_lessons: completedLessons,
      };
    });
  }

  private buildTutorBrief() {
    const state = this.getState();
    const lane = state.prefs.primary_lane;
    const profile = state.level_profiles[lane] ?? null;
    const levels = state.levels[lane] ?? null;
    const dueCards = readCards(this.storage, this.userId, `${DUE} ORDER BY due_at ASC, created_at DESC LIMIT 8`, this.now());
    const weakCards = readCards(
      this.storage,
      this.userId,
      `AND (lapses > 0 OR difficulty >= 5.5)
       ORDER BY lapses DESC, difficulty DESC, due_at ASC, created_at DESC LIMIT 6`,
    );
    const recentCorpus = this.storage.query<CorpusRow>(
      `SELECT ${columnsOf("user_corpus")} FROM user_corpus WHERE user_id = ? AND language = ? ORDER BY created_at DESC LIMIT 8`,
      this.userId,
      lane,
    );

    const lines: string[] = [
      `# Sprout Pre-Class Brief (${getLanguage(lane).regionalLabel})`,
      "",
      `- **Level:** ${levels ? describeLevels(levels) : "Not checked yet. Ask them to take the four-minute check before you pitch difficulty."}`,
      `- **Review Queue:** ${state.stats.due_cards} due / ${state.stats.total_cards} total cards (${state.stats.mastered_cards} mastered)`,
      `- **Saved Phrases:** ${state.stats.personal_corpus_count} saved real-life sentences`,
      "",
      "## Coaching Style",
      "- Phrase-first, spoken cadence (natural Hong Kong Cantonese / Taiwan Mandarin).",
      "- Explain meanings through character structure and everyday usage.",
      "",
    ];

    if (weakCards.length > 0) {
      lines.push("## Priority Trouble Spots");
      for (const c of weakCards) {
        const phrase = bundledText(c, lane).text || cardTexts(c)[0]?.text;
        const { reading } = bundledText(c, lane);
        lines.push(`- ${phrase}${reading ? ` (${reading})` : ""} — ${c.english}`);
      }
      lines.push("");
    }

    if (recentCorpus.length > 0) {
      lines.push("## Recent Personal Phrases to Reuse");
      for (const row of recentCorpus) {
        lines.push(`- ${row.text}${row.english ? ` — ${row.english}` : ""} [${row.source_label}]`);
      }
      lines.push("");
    }

    if (state.tutor_sessions.length > 0) {
      lines.push("## Recent Sessions");
      for (const sess of state.tutor_sessions.slice(0, 3)) {
        lines.push(`- ${sess.created_at.slice(0, 10)} · ${sess.title} (${sess.extracted_count} lines)`);
      }
    }

    return {
      lane,
      profile,
      levels,
      due_cards: dueCards,
      weak_cards: weakCards,
      recent_corpus: recentCorpus,
      markdown: lines.join("\n").trim(),
    };
  }
}

function safeJsonArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
