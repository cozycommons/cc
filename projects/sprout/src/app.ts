import type { z } from "zod";
import openBankData from "./data/open-bank.json";
import phrasePacksData from "./data/phrase-packs.json";
import { acceptsDirectSql, directSqlInput, directSqlPath, type DirectSqlRunner } from "./direct-sql";
import { failureResponse } from "./failures";
import { parseBody, type RouteContext, type SproutServices } from "./routes/context";
import { biteRoutes, recentBites } from "./routes/bites";
import { graphRoutes } from "./routes/graph";
import { speechRoutes } from "./routes/speech";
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
import { json, migrationRequest, type SproutStorage, type SqlRow } from "./storage";

interface PrefsRow extends SqlRow {
  id: number;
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

interface EarCardRow extends SqlRow {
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

const featureRoutes = [wordsRoutes, tableRoutes, speechRoutes, graphRoutes, biteRoutes];

const BOOT_CARDS = 40;
const MAX_STATE_CARDS = 60;
const BOOT_CARD_BYTES = 16_000;
const CARD_PAGE = 200;
// No searched column holds more than 500 characters. SQLite's LIKE fails on patterns over 50 bytes, so search uses instr.
const MAX_QUERY_LENGTH = 500;
const DUE = `due_at <= ? AND NOT EXISTS (
  SELECT 1 FROM saved_words JOIN known_words USING (lane, word, reading)
  WHERE saved_words.card_id = ear_cards.id AND known_words.source = 'tap'
)`;

const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;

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

function extractChineseLines(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const clean = line
      .replace(/^\s*(?:[-*•>]+\s*|\d+[.)]\s+)/, "")
      .replace(/\*\*/g, "")
      .trim();
    if (clean.length < 2 || clean.length > 220 || !HAN_RE.test(clean)) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
    if (out.length >= 60) break;
  }
  return out;
}

export class SproutApp {
  constructor(
    private readonly storage: SproutStorage,
    private readonly migrationToken?: string,
    private readonly now: () => number = Date.now,
    private readonly runDirectSql?: DirectSqlRunner,
    private readonly services: SproutServices = {},
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path.startsWith("/_admin/")) {
        return await migrationRequest(request, path, this.storage, this.migrationToken);
      }
      return await this.dispatch(request, url, path);
    } catch (error) {
      if (error instanceof ApiError) {
        return json({ detail: error.message }, error.status);
      }
      return failureResponse(error, request);
    }
  }

  private async dispatch(request: Request, url: URL, path: string): Promise<Response> {
    const method = request.method;

    if (method === "GET" && path === "/api/sprout/health") {
      return json({
        status: "ok",
        app: "sprout",
        user_id: request.headers.get("X-Commons-App-User")?.toLowerCase() ?? null,
        role: request.headers.get("X-Commons-App-Role") ?? "member",
      });
    }

    if (method === "POST" && path === directSqlPath) {
      if (!acceptsDirectSql(request) || !this.runDirectSql) {
        return json({ detail: "Not Found" }, 404);
      }
      const input = await parseBody(request, directSqlInput);
      return json(await this.runDirectSql(input));
    }

    if (method === "GET" && path === "/api/sprout/state") {
      const userId = request.headers.get("X-Commons-App-User")?.toLowerCase() ?? null;
      return json({ user_id: userId, user_prefs: readUserPrefs(this.storage), ...this.getState(url.searchParams.get("cards")) });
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
      return json(reviewWord(this.storage, input, this.now()));
    }

    if (method === "POST" && path === "/api/sprout/level-set") {
      const input = await parseBody(request, LevelSetInput);
      return json(this.saveLevelSet(input));
    }

    if (method === "GET" && path === "/api/sprout/corpus") {
      const q = (url.searchParams.get("q") ?? "").trim().slice(0, MAX_QUERY_LENGTH);
      const langParam = url.searchParams.get("language");
      const language = langParam === "cantonese" || langParam === "mandarin" ? langParam : undefined;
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

    const context: RouteContext = {
      request,
      url,
      path,
      method,
      userId: request.headers.get("X-Commons-App-User")?.toLowerCase() ?? "",
      storage: this.storage,
      services: this.services,
      now: this.now,
    };
    for (const handle of featureRoutes) {
      const response = await handle(context);
      if (response) return response;
    }

    return json({ detail: "Not Found" }, 404);
  }

  private ensurePrefs(): PrefsRow {
    const existing = this.storage.query<PrefsRow>("SELECT * FROM learner_prefs WHERE id = 1");
    if (existing.length > 0) return existing[0];
    const nowIso = new Date(this.now()).toISOString();
    this.storage.query(
      "INSERT INTO learner_prefs (id, primary_lane, bridge_visible, script_mode, local_plugin_url, updated_at) VALUES (1, 'cantonese', 1, 'traditional', '', ?)",
      nowIso,
    );
    return this.storage.query<PrefsRow>("SELECT * FROM learner_prefs WHERE id = 1")[0];
  }

  private formatPrefs(row: PrefsRow) {
    return {
      primary_lane: row.primary_lane as LaneType,
      bridge_visible: Boolean(row.bridge_visible),
      script_mode: row.script_mode,
      local_plugin_url: row.local_plugin_url,
      updated_at: row.updated_at,
    };
  }

  private count(source: string, ...bindings: number[]): number {
    return this.storage.query<{ count: number }>(`SELECT COUNT(*) AS count FROM ${source}`, ...bindings)[0]?.count ?? 0;
  }

  /** Boot gets a small, size-capped set. A caller that asks for `?cards=` gets that many, up to 60. */
  private firstCards(asked: string | null): EarCardRow[] {
    const limit = asked !== null && /^[1-9]\d{0,3}$/.test(asked) ? Math.min(Number(asked), MAX_STATE_CARDS) : null;
    const cards = this.storage.query<EarCardRow>(
      "SELECT * FROM ear_cards ORDER BY due_at ASC, created_at DESC, id LIMIT ?",
      limit ?? BOOT_CARDS,
    );
    if (limit !== null) return cards;
    let bytes = 0;
    return cards.filter((card) => (bytes += new TextEncoder().encode(JSON.stringify(card)).length) <= BOOT_CARD_BYTES);
  }

  private listCards(after: string) {
    const cards = this.storage.query<EarCardRow>(
      "SELECT * FROM ear_cards WHERE id > ? ORDER BY id LIMIT ?",
      after,
      CARD_PAGE + 1,
    );
    const page = cards.slice(0, CARD_PAGE);
    return { cards: page, next: cards.length > CARD_PAGE ? page[page.length - 1].id : null };
  }

  private getState(cards: string | null = null) {
    const prefs = this.formatPrefs(this.ensurePrefs());
    const levels = this.storage.query<LevelRow>("SELECT * FROM level_profiles ORDER BY lane");
    const levelProfiles: Record<string, LevelRow> = {};
    for (const row of levels) levelProfiles[row.lane] = row;

    const sessions = this.storage.query<TutorSessionSummary>(
      "SELECT id, lane, title, extracted_count, created_at FROM tutor_sessions ORDER BY created_at DESC LIMIT 12",
    );
    const completedLessons = this.storage
      .query<{ lesson_id: string }>(
        "SELECT lesson_id FROM course_progress ORDER BY completed_at ASC, lesson_id ASC",
      )
      .map((row) => row.lesson_id);

    return {
      prefs,
      level_profiles: levelProfiles,
      ear_cards: this.firstCards(cards),
      tutor_sessions: sessions,
      completed_lessons: completedLessons,
      recent_bites: recentBites(this.storage),
      stats: {
        total_cards: this.count("ear_cards"),
        due_cards: this.count(`ear_cards WHERE ${DUE}`, this.now()),
        mastered_cards: this.count("ear_cards WHERE reps >= 2 AND stability >= 3"),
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
      "UPDATE learner_prefs SET primary_lane = ?, bridge_visible = ?, script_mode = ?, local_plugin_url = ?, updated_at = ? WHERE id = 1",
      nextLane,
      nextBridge,
      nextScript,
      nextPlugin,
      nowIso,
    );
    return this.formatPrefs(this.ensurePrefs());
  }

  private getPhrasePacks(levelFilter: string | null) {
    const savedRows = this.storage.query<{ source_id: string; pack_id: string; reps: number; stability: number }>(
      "SELECT source_id, pack_id, reps, stability FROM ear_cards WHERE source_kind = 'phrase-pack'",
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
    const nowIso = new Date(nowMs).toISOString();

    return this.storage.transaction(() => {
      let inserted = 0;
      let skipped = 0;
      for (const item of targets) {
        const existing = this.storage.query<{ id: string }>(
          "SELECT id FROM ear_cards WHERE source_kind = 'phrase-pack' AND source_id = ?",
          item.id,
        );
        if (existing.length > 0) {
          skipped += 1;
          continue;
        }
        const bridgeNote = formatBridgeNotes(item.bridge_notes, item.note || "");
        this.storage.query(
          `INSERT INTO ear_cards (
            id, source_kind, source_id, pack_id, canto_trad, canto_jyutping,
            mando_trad, mando_pinyin, english, bridge_note, stability, difficulty,
            reps, lapses, due_at, last_reviewed_at, created_at
          ) VALUES (?, 'phrase-pack', ?, ?, ?, ?, ?, ?, ?, ?, 1.0, 5.0, 0, 0, ?, NULL, ?)`,
          crypto.randomUUID(),
          item.id,
          pack.id,
          item.canto_trad,
          item.canto_jyutping,
          item.mando_trad,
          item.mando_pinyin,
          item.english,
          bridgeNote,
          nowMs,
          nowIso,
        );
        inserted += 1;
      }
      return { pack_id: pack.id, inserted, skipped };
    });
  }

  private createCard(input: z.infer<typeof CardCreateInput>) {
    if (!input.canto_trad && !input.mando_trad) {
      throw new ApiError(422, "Provide at least canto_trad or mando_trad");
    }
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const id = crypto.randomUUID();
    const sourceId = input.source_id ?? "";
    if (sourceId) {
      const existing = this.storage.query<EarCardRow>(
        "SELECT * FROM ear_cards WHERE source_kind = ? AND source_id = ?",
        input.source_kind,
        sourceId,
      );
      if (existing.length > 0) return existing[0];
    }

    this.storage.query(
      `INSERT INTO ear_cards (
        id, source_kind, source_id, pack_id, canto_trad, canto_jyutping,
        mando_trad, mando_pinyin, english, bridge_note, stability, difficulty,
        reps, lapses, due_at, last_reviewed_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1.0, 5.0, 0, 0, ?, NULL, ?)`,
      id,
      input.source_kind,
      sourceId,
      input.pack_id,
      input.canto_trad,
      input.canto_jyutping,
      input.mando_trad,
      input.mando_pinyin,
      input.english,
      input.bridge_note,
      nowMs,
      nowIso,
    );
    return this.storage.query<EarCardRow>("SELECT * FROM ear_cards WHERE id = ?", id)[0];
  }

  private deleteCard(cardId: string) {
    const existing = this.storage.query<{ id: string }>("SELECT id FROM ear_cards WHERE id = ?", cardId);
    if (existing.length === 0) throw new ApiError(404, "Card not found");
    this.storage.transaction(() => {
      this.storage.query("DELETE FROM review_logs WHERE card_id = ?", cardId);
      this.storage.query("DELETE FROM saved_words WHERE card_id = ?", cardId);
      this.storage.query("DELETE FROM ear_cards WHERE id = ?", cardId);
    });
    return { deleted: true, id: cardId };
  }

  private saveLevelSet(input: z.infer<typeof LevelSetInput>) {
    const nowIso = new Date(this.now()).toISOString();
    this.storage.query(
      `INSERT INTO level_profiles (lane, ear_band, tone_score, read_band, speak_band, summary, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(lane) DO UPDATE SET
         ear_band = excluded.ear_band,
         tone_score = excluded.tone_score,
         read_band = excluded.read_band,
         speak_band = excluded.speak_band,
         summary = excluded.summary,
         updated_at = excluded.updated_at`,
      input.lane,
      input.ear_band,
      Math.round(input.tone_score * 10) / 10,
      input.read_band,
      input.speak_band,
      input.summary,
      nowIso,
    );
    return this.storage.query<LevelRow>("SELECT * FROM level_profiles WHERE lane = ?", input.lane)[0];
  }

  private searchCorpus(query: string, language: LaneType | undefined, limit: number, includeOpen: boolean) {
    const clauses: string[] = [];
    const bindings: (string | number | null)[] = [];
    if (language) {
      clauses.push("language = ?");
      bindings.push(language);
    }
    if (query) {
      const columns = ["text", "reading", "english", "notes", "source_label"];
      clauses.push(`(${columns.map((column) => `instr(lower(${column}), lower(?)) > 0`).join(" OR ")})`);
      bindings.push(...columns.map(() => query));
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.storage.query<CorpusRow>(
      `SELECT * FROM user_corpus ${where} ORDER BY created_at DESC LIMIT ?`,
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
            return (
              bp.canto_trad.toLowerCase().includes(needle) ||
              bp.mando_trad.toLowerCase().includes(needle) ||
              bp.canto_jyutping.toLowerCase().includes(needle) ||
              bp.mando_pinyin.toLowerCase().includes(needle) ||
              bp.english.toLowerCase().includes(needle)
            );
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
          "SELECT id FROM user_corpus WHERE language = ? AND text = ?",
          item.language,
          item.text,
        );
        if (existing.length > 0) {
          duplicates += 1;
          continue;
        }
        const corpusId = crypto.randomUUID();
        this.storage.query(
          `INSERT INTO user_corpus (id, language, text, reading, english, source_label, notes, tags, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          this.storage.query(
            `INSERT OR IGNORE INTO ear_cards (
              id, source_kind, source_id, pack_id, canto_trad, canto_jyutping,
              mando_trad, mando_pinyin, english, bridge_note, stability, difficulty,
              reps, lapses, due_at, last_reviewed_at, created_at
            ) VALUES (?, 'corpus', ?, '', ?, ?, ?, ?, ?, ?, 1.0, 5.0, 0, 0, ?, NULL, ?)`,
            crypto.randomUUID(),
            corpusId,
            item.language === "cantonese" ? item.text : "",
            item.language === "cantonese" ? item.reading : "",
            item.language === "mandarin" ? item.text : "",
            item.language === "mandarin" ? item.reading : "",
            item.english || item.text,
            item.notes,
            nowMs,
            nowIso,
          );
          cardsAdded += 1;
        }
      }

      return { inserted, duplicates, cards_added: cardsAdded };
    });
  }

  private deleteCorpusItem(id: string) {
    const existing = this.storage.query<{ id: string }>("SELECT id FROM user_corpus WHERE id = ?", id);
    if (existing.length === 0) throw new ApiError(404, "Corpus item not found");
    this.storage.query("DELETE FROM user_corpus WHERE id = ?", id);
    return { deleted: true, id };
  }

  private saveTutorSession(input: z.infer<typeof TutorSessionInput>) {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const extracted = input.ingest_lines ? extractChineseLines(input.raw_notes) : [];
    const sessionId = crypto.randomUUID();

    return this.storage.transaction(() => {
      this.storage.query(
        "INSERT INTO tutor_sessions (id, lane, title, raw_notes, extracted_count, created_at) VALUES (?, ?, ?, ?, ?, ?)",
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
          "SELECT id FROM user_corpus WHERE language = ? AND text = ?",
          input.lane,
          line,
        );
        if (exists.length === 0) {
          const corpusId = crypto.randomUUID();
          this.storage.query(
            `INSERT INTO user_corpus (id, language, text, reading, english, source_label, notes, tags, created_at)
             VALUES (?, ?, ?, '', '', ?, '', '["tutor"]', ?)`,
            corpusId,
            input.lane,
            line,
            input.title.slice(0, 80),
            nowIso,
          );
          ingested += 1;

          if (input.add_to_review) {
            this.storage.query(
              `INSERT OR IGNORE INTO ear_cards (
                id, source_kind, source_id, pack_id, canto_trad, canto_jyutping,
                mando_trad, mando_pinyin, english, bridge_note, stability, difficulty,
                reps, lapses, due_at, last_reviewed_at, created_at
              ) VALUES (?, 'tutor', ?, '', ?, '', ?, '', ?, ?, 1.0, 5.0, 0, 0, ?, NULL, ?)`,
              crypto.randomUUID(),
              corpusId,
              input.lane === "cantonese" ? line : "",
              input.lane === "mandarin" ? line : "",
              `From ${input.title}`,
              "",
              nowMs,
              nowIso,
            );
            cardsAdded += 1;
          }
        }
      }

      const session = this.storage.query<TutorSessionRow>(
        "SELECT * FROM tutor_sessions WHERE id = ?",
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
          `INSERT INTO course_progress (lesson_id, course_id, completed_at)
           VALUES (?, ?, ?)
           ON CONFLICT(lesson_id) DO UPDATE SET
             course_id = excluded.course_id`,
          input.lesson_id,
          input.course_id,
          nowIso,
        );
      } else {
        this.storage.query("DELETE FROM course_progress WHERE lesson_id = ?", input.lesson_id);
      }
      const completedLessons = this.storage
        .query<{ lesson_id: string }>(
          "SELECT lesson_id FROM course_progress ORDER BY completed_at ASC, lesson_id ASC",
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
    const dueCards = this.storage.query<EarCardRow>(
      `SELECT * FROM ear_cards WHERE ${DUE} ORDER BY due_at ASC, created_at DESC LIMIT 8`,
      this.now(),
    );
    const weakCards = this.storage.query<EarCardRow>(
      `SELECT * FROM ear_cards WHERE lapses > 0 OR difficulty >= 5.5
       ORDER BY lapses DESC, difficulty DESC, due_at ASC, created_at DESC LIMIT 6`,
    );
    const recentCorpus = this.storage.query<CorpusRow>(
      "SELECT * FROM user_corpus WHERE language = ? ORDER BY created_at DESC LIMIT 8",
      lane,
    );

    const lines: string[] = [
      `# Sprout Pre-Class Brief (${lane === "cantonese" ? "Hong Kong Cantonese" : "Taiwan Mandarin"})`,
      "",
      profile
        ? `- **Measured 4-Axis Level:** Ear L${profile.ear_band} · Tone ${profile.tone_score}% · Read L${profile.read_band} · Speak L${profile.speak_band}${profile.summary ? ` (${profile.summary})` : ""}`
        : "- **Measured 4-Axis Level:** Not calibrated yet — run a quick 4-axis Level-Set check before pitching difficulty.",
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
        const phrase = lane === "cantonese" ? c.canto_trad || c.mando_trad : c.mando_trad || c.canto_trad;
        const reading = lane === "cantonese" ? c.canto_jyutping : c.mando_pinyin;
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
