import type { SqlRow } from "../src/storage";

export const CARD = "card-1";
export const DAY = "2026-12-20";
const AT = "2026-12-20T00:00:00.000Z";
const word = { lane: "cantonese", word: "其實", reading: "kei4 sat6" };
const line = { clip_id: "clip-1", line_id: "line-1", lane: "cantonese", text: "其實", english: "actually", clip_audio_ref: null };

/** A backup with a row in every learner table. Two owners get the same IDs and keys, and only the text says whose it is. */
export function backupOf(owner: string, mastery: number): Record<string, SqlRow[]> {
  const card = { pack_id: "", english: owner, bridge_note: owner, stability: 9, difficulty: 6, lapses: 1, last_reviewed_at: AT, created_at: AT };
  return {
    learner_prefs: [{ id: 1, primary_lane: "cantonese", bridge_visible: 1, script_mode: "traditional", local_plugin_url: `https://${owner}.test`, updated_at: AT }],
    user_prefs: [{ id: 1, strictness: "normal", heritage_tolerance: 0, reading_mode: "both", display_opts: "{}", voice_ref: null, audience_preset: null, onboarding_completed: 1, focus_node_ids: '["char:實"]', avatar_id: "frog", journey_marks: "{}", updated_at: AT }],
    level_profiles: [{ lane: "cantonese", ear_band: mastery, tone_score: 50, read_band: 1, speak_band: 1, summary: owner, updated_at: AT }],
    ear_cards: [
      { ...card, id: CARD, source_kind: "watch", source_id: "cantonese:其實:kei4 sat6", canto_trad: "其實", canto_jyutping: "kei4 sat6", mando_trad: "", mando_pinyin: "", reps: 2, due_at: 0 },
      { ...card, id: "card-2", source_kind: "custom", source_id: "shared", canto_trad: "", canto_jyutping: "", mando_trad: "謝謝", mando_pinyin: owner, reps: 0, due_at: 1 },
    ],
    card_texts: [
      { card_id: CARD, lang: "cantonese", text: "其實", reading: "kei4 sat6", notes: owner, audio_ref: null },
      { card_id: CARD, lang: "spanish", text: owner, reading: "", notes: "", audio_ref: null },
      { card_id: "card-2", lang: "mandarin", text: "謝謝", reading: owner, notes: "", audio_ref: null },
    ],
    review_logs: [{ id: "log-1", card_id: CARD, rating: 3, reviewed_at: AT, hint: 0, mode: "speak" }],
    user_corpus: [{ id: "corpus-1", language: "cantonese", text: "唔該借借", reading: "", english: owner, source_label: owner, notes: owner, tags: "[]", created_at: AT }],
    tutor_sessions: [{ id: "session-1", lane: "cantonese", title: owner, raw_notes: owner, extracted_count: 1, created_at: AT }],
    course_progress: [{ lesson_id: "lesson-1", course_id: owner, completed_at: AT }],
    known_words: [{ lane: "mandarin", word: "其實", reading: "qí shí", source: mastery === 1 ? "tap" : "review", known_at: AT }],
    saved_words: [{ ...word, card_id: CARD, clip_id: "", line_id: "", word_id: "", line_text: owner, line_english: owner, clip_audio_ref: null, memory_trick: owner, created_at: AT }],
    saved_lines: [{ ...line, english: owner, created_at: AT }],
    graph_progress: [{ node_id: "pattern:kei4-sat6", mastery, updated_at: AT }],
    bite_history: [{ bite_id: "bite-1", day: DAY, lane: "cantonese", seen_at: AT, feedback: mastery === 1 ? "again" : "boring" }],
    solo_days: [{ lane: "cantonese", day: DAY, bites: JSON.stringify([{ slot: 1, biteId: "bite-1", title: owner }]) }],
    level_lines: [{ lane: "cantonese", line: "ear", level: mastery, source: "measured", note: "", changed_day: DAY, next_level: mastery + 1, next_day: DAY, reach_day: null, floor_day: null, revisit: JSON.stringify([owner]), mixed_until: null }],
    level_checks: [{ lane: "cantonese", player: mastery === 1 ? "adult" : "child", background: "a_lot", speaks_other: 0, day: DAY }],
    level_events: [{ seq: 1, lane: "cantonese", line: "ear", kind: "reach", level: mastery, item: owner, hit: 1, day: DAY }],
  };
}

type Call = readonly [method: string, path: string, body?: unknown];

const newWord = { ...word, word: "所以", reading: "so2 ji5", clip_id: "", line_id: "", word_id: "", line_text: "", line_english: "", clip_audio_ref: null, english: "so" };

export const readRoutes: readonly Call[] = [
  "health", "state", "state?cards=60", "cards", `cards?after=${CARD}`, "corpus", "corpus?q=owner&include_open=1", "corpus?language=cantonese&q=a",
  "brief", "phrase-packs", "phrase-packs?level=L1", "open-bank", "words", "user-prefs", "tables", "graph/progress", "graph/progress?lane=mandarin", "graph/focus",
].map((path) => ["GET", `/api/sprout/${path}`]);

/** Every write a learner can make, against the IDs in `backupOf`. Deletes come last. Family tables have IDs of their own and are not here. */
export const writeRoutes: readonly Call[] = ([
  ["PATCH", "prefs", { primary_lane: "mandarin", local_plugin_url: "" }],
  ["PATCH", "user-prefs", { strictness: "gentle" }],
  ["POST", "level-set", { lane: "cantonese", ear_band: 4, tone_score: 1, read_band: 4, speak_band: 4 }],
  ["POST", "levels/settle", { day: DAY }],
  ["POST", "levels/event", { lane: "cantonese", line: "ear", kind: "too_easy", from: 1, day: DAY }],
  ["POST", "levels/check", {
    lane: "cantonese", day: DAY, player: "several", background: "none", speaks_other: true,
    lines: Object.fromEntries(["ear", "mouth", "tune", "eyes"].map((line) => [line, { level: 0, source: "unknown", note: "stopped" }])),
  }],
  ["POST", "phrase-packs/import", { pack_id: "PACK" }],
  ["POST", "cards", { source_id: "shared", english: "kept", mando_trad: "謝謝" }],
  ["POST", "cards", { source_id: "new", english: "new", texts: { spanish: { text: "hola" }, cantonese: { text: "你好", notes: "n" } } }],
  ["POST", "review", { card_id: CARD, rating: 3, mode: "speak" }],
  ["POST", "words/review", { card_id: CARD, rating: 1 }],
  ["POST", "corpus/ingest", { items: [{ language: "cantonese", text: "唔該借借" }, { language: "cantonese", text: "新句" }], add_to_review: true }],
  ["POST", "tutor", { lane: "cantonese", title: "Class", raw_notes: "- 唔該借借\n- 一杯凍檸茶", add_to_review: true }],
  ["POST", "course-progress", { lesson_id: "lesson-1", course_id: "moved", completed: true }],
  ["POST", "course-progress", { lesson_id: "lesson-1", course_id: "moved", completed: false }],
  ["POST", "bites/day", { lane: "cantonese", day: DAY, bites: [{ slot: 1, biteId: "other", title: "Other" }] }],
  ["POST", "bites/seen", { bite_id: "bite-1", lane: "mandarin", day: DAY, feedback: "too_hard" }],
  ["POST", "words", { ...newWord, ...word }],
  ["POST", "words/save", newWord],
  ["PATCH", `words/${CARD}`, { memory_trick: "changed" }],
  ["PUT", "known-words", { ...word, known: true }],
  ["DELETE", "words/known", word],
  ["PUT", "known-words", { lane: "mandarin", word: "其實", reading: "qí shí", known: false }],
  ["POST", "saved-lines", line],
  ["POST", "lines/save", { ...line, line_id: "line-2" }],
  ["PUT", "graph/progress", { node_id: "pattern:kei4-sat6", mastery: 0 }],
  ["POST", "graph/node-event", { node_id: "pattern:kei4-sat6", event: "mastered" }],
  ["POST", "graph/focus", { node_id: "char:實" }],
  ["DELETE", "saved-lines/clip-1/line-1"],
  ["DELETE", "corpus/corpus-1"],
  ["DELETE", `cards/${CARD}`],
] as const).map(([method, path, body]) => [method, `/api/sprout/${path}`, body]);
