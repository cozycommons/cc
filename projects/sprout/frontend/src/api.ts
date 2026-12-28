import type { CheckInput, LaneLevels, LevelEventInput, LevelsByLane, Line } from "../../src/contracts/levels.ts";
import type { RecentBite } from "../../src/contracts/table.ts";
import type { LaneType } from "../../src/contracts/watch.ts";
import type { CardText, ReviewExtras, UserPrefs } from "../../src/contracts/words.ts";
import type { StarterLanguage } from "./languages";
import { isLibraryList } from "./libraries";
import { isRead, REQUEST_MS, SIGNED_OUT_EVENT, steadyFetch, within } from "./steady";

/** The language the app is in. Saved words, cards and phrases can be in any `LaneType`. */
export type Lane = StarterLanguage;

export interface SproutHealth {
  status: string;
  app: string;
  user_id: string | null;
  role: string;
}

export interface SproutPrefs {
  primary_lane: Lane;
  bridge_visible: boolean;
  script_mode: "traditional" | "simplified";
  local_plugin_url: string;
  updated_at: string;
}

export interface LevelProfile {
  lane: LaneType;
  ear_band: number;
  tone_score: number;
  read_band: number;
  speak_band: number;
  summary: string;
  updated_at: string;
}

export interface EarCard {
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
  texts?: Partial<Record<LaneType, CardText>>;
}

export interface TutorSession {
  id: string;
  lane: LaneType;
  title: string;
  extracted_count: number;
  created_at: string;
}

export interface SproutState {
  user_id: string | null;
  user_prefs: UserPrefs;
  prefs: SproutPrefs;
  level_profiles: Record<string, LevelProfile>;
  /** The four lines of each language. A language nobody has started has none. */
  levels?: LevelsByLane;
  /** The cards due first. `stats.total_cards` counts them all and `allCards` loads them. */
  ear_cards: EarCard[];
  tutor_sessions: TutorSession[];
  completed_lessons?: string[];
  recent_bites?: RecentBite[];
  stats: {
    total_cards: number;
    due_cards: number;
    mastered_cards: number;
    total_reviews: number;
    personal_corpus_count: number;
    open_phrase_packs: number;
    completed_lessons?: number;
  };
}

export type BridgeNoteEntry =
  | string
  | { canto?: string; mando?: string; kind?: string; note: string };

export interface PhrasePackItem {
  id: string;
  band: number;
  canto_trad: string;
  canto_jyutping: string;
  canto_units: [string, string][];
  mando_trad: string;
  mando_pinyin: string;
  mando_units: [string, string][];
  english: string;
  note?: string;
  bridge_notes?: BridgeNoteEntry[];
  has_trap?: boolean;
  author?: string;
  source_url?: string;
  license?: string;
  audio_canto_url?: string;
  audio_mando_url?: string;
  in_review: boolean;
  mastered: boolean;
}

export interface PhrasePack {
  id: string;
  level: "L1" | "L2" | "L3" | "L4";
  band: number;
  title: string;
  focus: string;
  character_hooks: { char: string; note: string }[];
  license: string;
  items: PhrasePackItem[];
  saved_count: number;
  mastered_count: number;
}

export interface MinimalPair {
  id: string;
  language: LaneType;
  contrast: string;
  focus: string;
  tip: string;
  corpus_anchor: string;
  a: { hanzi: string; target_char: string; reading: string; english: string };
  b: { hanzi: string; target_char: string; reading: string; english: string };
}

export interface LearnShelfItem {
  id: string;
  title: string;
  creator: string;
  kind: string;
  job: string;
  lang: "yue" | "cmn" | "both";
  stage: "start" | "soon";
  url: string;
  first_pick?: { label: string; url: string };
  why: string;
}

export interface OpenBank {
  license: string;
  minimal_pairs: Record<Lane, MinimalPair[]>;
  learn_shelf: LearnShelfItem[];
}

export interface CorpusItem {
  id: string;
  language: LaneType;
  text: string;
  reading: string;
  english: string;
  source_label: string;
  notes: string;
  tags: string[];
  created_at: string;
}

export interface CorpusSearchResult {
  items: CorpusItem[];
  total: number;
  open_matches: PhrasePackItem[];
}

export interface TutorBrief {
  lane: LaneType;
  profile: LevelProfile | null;
  markdown: string;
}

let accountHeader: string | null = null;

export function setAccountScope(userId: string | null): void {
  accountHeader = userId ? userId.toLowerCase() : null;
}

export function api<T>(path: string, init: RequestInit = {}, repeatable = isRead(init)): Promise<T> {
  if (!repeatable) return sendRequest<T>(path, init, false);
  return within(REQUEST_MS, init.signal, (signal) => sendRequest<T>(path, { ...init, signal }, true));
}

async function sendRequest<T>(path: string, init: RequestInit, repeatable: boolean): Promise<T> {
  const headers = new Headers(init.headers);
  if (accountHeader) headers.set("X-Sprout-Account", accountHeader);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await steadyFetch(path, { ...init, headers }, repeatable);
  // Only a confirmed sign-out is a 401. A sign-in that could not be checked is a 503.
  if (response.status === 401) window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail =
      payload && typeof payload === "object" && "detail" in payload && typeof payload.detail === "string"
        ? payload.detail
        : `Request failed (${response.status})`;
    throw Object.assign(new Error(detail), { status: response.status });
  }
  return payload as T;
}

export interface ActiveRelease {
  release: string;
  channel: string;
  source?: string;
  manifest: import("@cozy/app/release").ReleaseManifest;
}

export const sproutApi = {
  health: () => api<SproutHealth>("/api/sprout/health"),
  state: () => api<SproutState>("/api/sprout/state"),
  allCards: async (): Promise<EarCard[]> => {
    const cards: EarCard[] = [];
    for (let after: string | null = ""; after !== null; ) {
      const page: { cards: EarCard[]; next: string | null } = await api(`/api/sprout/cards?after=${encodeURIComponent(after)}`);
      cards.push(...page.cards);
      after = page.next;
    }
    return cards.sort((a, b) => a.due_at - b.due_at || b.created_at.localeCompare(a.created_at));
  },
  openBank: () => api<OpenBank>("/api/sprout/open-bank"),
  phrasePacks: () => api<{ license: string; packs: PhrasePack[] }>("/api/sprout/phrase-packs"),
  release: async (channel = "live"): Promise<ActiveRelease | null> => {
    const headers = new Headers();
    if (accountHeader) headers.set("X-Sprout-Account", accountHeader);
    const response = await fetch(`/api/release/${encodeURIComponent(channel)}`, { headers });
    if (response.status === 404) return null;
    if (!response.ok) return null;
    return (await response.json()) as ActiveRelease;
  },
  updatePrefs: (patch: Partial<Pick<SproutPrefs, "primary_lane" | "bridge_visible" | "script_mode" | "local_plugin_url">>) =>
    api<SproutPrefs>("/api/sprout/prefs", { method: "PATCH", body: JSON.stringify(patch) }),
  importPack: (pack_id: string, item_id?: string) =>
    api<{ pack_id: string; inserted: number; skipped: number }>("/api/sprout/phrase-packs/import", {
      method: "POST",
      body: JSON.stringify(item_id ? { pack_id, item_id } : { pack_id }),
    }),
  createCard: (card: {
    source_kind?: string;
    source_id?: string;
    pack_id?: string;
    canto_trad?: string;
    canto_jyutping?: string;
    mando_trad?: string;
    mando_pinyin?: string;
    texts?: Partial<Record<LaneType, Partial<CardText> & Pick<CardText, "text">>>;
    english: string;
    bridge_note?: string;
  }) => api<EarCard>("/api/sprout/cards", { method: "POST", body: JSON.stringify(card) }),
  deleteCard: (id: string) => api<{ deleted: boolean }>(`/api/sprout/cards/${encodeURIComponent(id)}`, { method: "DELETE" }),
  review: (card_id: string, rating: 1 | 2 | 3 | 4, extras: ReviewExtras = {}) =>
    api<{ card: EarCard; interval_days: number }>("/api/sprout/review", {
      method: "POST",
      body: JSON.stringify({ card_id, rating, ...extras }),
    }),
  saveCheck: (input: CheckInput) => api<LaneLevels>("/api/sprout/levels/check", { method: "POST", body: JSON.stringify(input) }),
  levelEvent: (input: LevelEventInput) => api<LaneLevels>("/api/sprout/levels/event", { method: "POST", body: JSON.stringify(input) }),
  settleLevels: (day: string) =>
    api<{ moved: { lane: string; line: Line; from: number; to: number }[]; levels: LevelsByLane }>(
      "/api/sprout/levels/settle",
      { method: "POST", body: JSON.stringify({ day }) },
      true,
    ),
  searchCorpus: (q = "", language?: LaneType) => {
    const qs = new URLSearchParams({ include_open: "1" });
    if (q) qs.set("q", q);
    if (language) qs.set("language", language);
    return api<CorpusSearchResult>(`/api/sprout/corpus?${qs.toString()}`);
  },
  ingestCorpus: (
    items: { language: LaneType; text: string; reading?: string; english?: string; source_label?: string; notes?: string }[],
    add_to_review = false,
  ) =>
    api<{ inserted: number; duplicates: number; cards_added: number }>("/api/sprout/corpus/ingest", {
      method: "POST",
      body: JSON.stringify({ items, add_to_review }),
    }),
  deleteCorpusItem: (id: string) =>
    api<{ deleted: boolean }>(`/api/sprout/corpus/${encodeURIComponent(id)}`, { method: "DELETE" }),
  saveTutorSession: (input: {
    lane: LaneType;
    title: string;
    raw_notes: string;
    ingest_lines?: boolean;
    add_to_review?: boolean;
  }) =>
    api<{ session: TutorSession; extracted_lines: number; ingested: number; cards_added: number }>("/api/sprout/tutor", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  brief: () => api<TutorBrief>("/api/sprout/brief"),
  setCourseProgress: (lesson_id: string, course_id: string, completed: boolean) =>
    api<{ lesson_id: string; course_id: string; completed: boolean; completed_lessons: string[] }>(
      "/api/sprout/course-progress",
      { method: "POST", body: JSON.stringify({ lesson_id, course_id, completed }) },
      true,
    ),
};

export interface FridgeLibraryItem {
  library_id: string;
  label: string;
  kind: "media" | "site" | "game";
  entry: string;
  app: string | null;
  member_count: number;
  bytes: number;
  published_at: string;
}

export interface FridgeMember {
  path: string;
  size: number;
  content_type: string;
  state: "cold" | "queued" | "filling" | "hot";
  bytes_ready?: number;
  pinned: boolean;
}

export interface FridgeTicket {
  base_url: string;
  expires_at: string;
  content_origin_isolated?: boolean;
}

function fridgeRequest<T>(path: string, init?: RequestInit): Promise<T> {
  return within(REQUEST_MS, init?.signal, (signal) => sendFridgeRequest<T>(path, { ...init, signal }));
}

async function sendFridgeRequest<T>(path: string, init: RequestInit): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await steadyFetch(path, { ...init, headers, credentials: "same-origin" }, true);
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const code =
      payload && typeof payload === "object" && "error" in payload && payload.error && typeof payload.error === "object" && "code" in payload.error && typeof payload.error.code === "string"
        ? payload.error.code
        : "";
    throw Object.assign(new Error(code || `Fridge request failed (${response.status})`), { code, status: response.status });
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Invalid JSON response from Fridge");
  }
  return payload as T;
}

const PUBLIC_HTTP_ORIGIN = /^http:\/\/(?!(?:localhost|127\.0\.0\.1)(?:[:/]|$))/i;

function withHttpsBaseUrl(ticket: FridgeTicket): FridgeTicket {
  if (typeof ticket?.base_url !== "string") return ticket;
  return { ...ticket, base_url: ticket.base_url.replace(PUBLIC_HTTP_ORIGIN, "https://") };
}

export const fridgeApi = {
  /** Rejects when the list did not load, so a failure is never mistaken for an empty Fridge. */
  library: async (): Promise<FridgeLibraryItem[]> => {
    const data = await fridgeRequest<{ items?: unknown } | null>("/_commons/fridge/library");
    if (!isLibraryList(data?.items)) throw new Error("Fridge returned an invalid library list");
    return data.items;
  },
  members: (libraryId: string, cursor?: string) =>
    fridgeRequest<{ members: FridgeMember[]; next: string | null }>(
      `/_commons/fridge/library/${encodeURIComponent(libraryId)}/members${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
    ),
  warm: (libraryId: string, paths: string[]) =>
    fridgeRequest<{ items: { path: string; state: string }[] }>(
      `/_commons/fridge/library/${encodeURIComponent(libraryId)}/warm`,
      { method: "POST", body: JSON.stringify({ paths }) },
    ),
  ticket: (libraryId: string) =>
    fridgeRequest<FridgeTicket>(`/_commons/fridge/library/${encodeURIComponent(libraryId)}/ticket`, {
      method: "POST",
      body: "{}",
    }).then(withHttpsBaseUrl),
};
