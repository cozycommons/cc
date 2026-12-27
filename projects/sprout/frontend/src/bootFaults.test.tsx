import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import feedFixture from "../../tests/fixtures/feed.json";
import bitesFixture from "../../tests/fixtures/bites.json";
import graphFixture from "../../tests/fixtures/graph.json";
import { defaultUserPrefs } from "../../src/contracts/defaults.ts";
import { fridgeApi, type EarCard, type FridgeLibraryItem } from "./api";
import { clearFridgeDataCache, fetchFridgeJson, loadFridgeCatalog } from "./fridgeData";
import { keepLibraries, keptJson, keptLibraries } from "./fridgeKeep";
import { clearPublished } from "./graph/feed";
import { WATCH_FEED_LABEL } from "./libraries";
import { savePlace, type Place } from "./navigation";
import SproutApp from "./SproutApp";
import { SIGNED_OUT_EVENT } from "./steady";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const USER = "10000000-0000-4000-8000-00000000000a";
const TABLE = "20000000-0000-4000-8000-000000000001";
const FILES = "https://files.example/c/";
const hang = () => new Promise<Response>(() => undefined);
const library = (label: string, library_id = label): FridgeLibraryItem => ({
  library_id, label, kind: "media", entry: "", app: "sprout", member_count: 1, bytes: 1, published_at: "2026-12-20T00:00:00Z",
});
const card = (id: string, canto_trad: string): EarCard => ({
  id, source_kind: "custom", source_id: "", pack_id: "", canto_trad, canto_jyutping: "", mando_trad: "", mando_pinyin: "",
  english: `Meaning ${id}`, bridge_note: "", stability: 1, difficulty: 5, reps: 0, lapses: 0, due_at: 0, last_reviewed_at: null,
  created_at: "2026-12-20T00:00:00Z",
});

let container: HTMLDivElement;
let root: Root;
let kept: Map<string, Response>;
let requests: string[];
let answers: Record<string, () => Promise<Response> | Response>;
let state: Record<string, unknown> & { ear_cards: EarCard[]; stats: Record<string, number> };

beforeEach(async () => {
  if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
  await Promise.all([import("./journey/JourneyView"), import("./library/LibraryHub"), import("./library/PracticeSection"), import("./words/WordsView")]);
  vi.useFakeTimers();
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearFridgeDataCache();
  clearPublished();
  requests = [];
  kept = new Map();
  const cache = {
    match: async (url: string) => kept.get(url)?.clone(),
    put: async (url: string, response: Response) => void kept.set(url, response),
    keys: async () => [...kept.keys()].map((url) => ({ url })),
    delete: async (url: string) => kept.delete(url),
  };
  vi.stubGlobal("caches", { open: async () => cache, delete: async () => kept.clear() });
  state = {
    user_id: USER,
    user_prefs: { ...defaultUserPrefs, onboarding_completed: true },
    prefs: { primary_lane: "cantonese", bridge_visible: true, script_mode: "traditional", local_plugin_url: "", updated_at: "" },
    level_profiles: {}, ear_cards: [], tutor_sessions: [], completed_lessons: [],
    stats: { total_cards: 0, due_cards: 0, mastered_cards: 0, total_reviews: 0, personal_corpus_count: 0, open_phrase_packs: 0 },
  };
  answers = {
    "/api/sprout/state": () => Response.json(state),
    "/api/sprout/tables": () => Response.json({ tables: [] }),
    "/api/sprout/graph/progress": () => Response.json({ nodes: [] }),
    "/api/sprout/words": () => Response.json({ words: [], known: [], lines: [] }),
    "/_commons/fridge/library": () => Response.json({ items: [] }),
    [`/_commons/fridge/library/${WATCH_FEED_LABEL}/ticket`]: () =>
      Response.json({ base_url: FILES, expires_at: "2099-01-01T00:00:00Z" }),
    [`/_commons/fridge/library/${WATCH_FEED_LABEL}/members`]: () =>
      Response.json({ members: ["graph.json", "bites.json"].map((path) => ({ path })), next: null }),
    [`${FILES}graph.json`]: () => Response.json(graphFixture),
    [`${FILES}bites.json`]: () => Response.json(bitesFixture),
    [`${FILES}feed.json`]: () => Response.json(feedFixture),
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input).split("?")[0];
    requests.push(path);
    return answers[path]?.() ?? Response.json({ detail: "Internal server error" }, { status: 500 });
  }));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const open = async (place?: Place) => {
  if (place) savePlace(place, "replace");
  await act(async () => root.render(<SproutApp />));
  await pass(0);
};
const button = (name: string) => [...container.querySelectorAll("button")].find((entry) => entry.textContent === name);
const savedBites = () => window.localStorage.getItem(`sprout:${USER}:bites:cantonese`);

describe("a Fridge list that fails", () => {
  test.each([
    ["503", () => Response.json({}, { status: 503 })],
    ["403", () => Response.json({}, { status: 403 })],
    ["404", () => Response.json({}, { status: 404 })],
    ["a page that is not a list", () => Response.json({ ok: true })],
    ["no answer at all", hang],
    ["a dropped connection", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("%s never wipes the kept list or files", async (_, answer) => {
    keepLibraries(USER, [library(WATCH_FEED_LABEL)]);
    for (const [path, data] of [["feed.json", feedFixture], ["bites.json", bitesFixture]] as const) {
      await keptJson(WATCH_FEED_LABEL, path, async () => data);
    }
    answers["/_commons/fridge/library"] = answer;
    await open();
    await pass(15_000);
    expect(keptLibraries(USER)).toEqual([library(WATCH_FEED_LABEL)]);
    expect([...kept.keys()].filter((url) => /(feed|bites)\.json$/.test(url))).toHaveLength(2);
    expect(button("Start today")?.disabled).toBe(false);
  });

  test("says so, keeps every page usable, and recovers on its own", async () => {
    answers["/_commons/fridge/library"] = () => Response.json({}, { status: 503 });
    await open({ tab: "library", section: "courses" });
    await pass(1_500);
    expect(container.textContent).toContain("Your Fridge is not answering");
    expect(container.textContent).not.toContain("Loading Sprout");
    expect(keptLibraries(USER)).toBeNull();

    answers["/_commons/fridge/library"] = () => Response.json({ items: [library("canto-101")] });
    await pass(4_100);
    expect(container.textContent).not.toContain("Your Fridge is not answering");
    expect(keptLibraries(USER)).toHaveLength(1);
  });

  test("a list that arrives after signing out is not kept", async () => {
    let arrive: (response: Response) => void = () => undefined;
    answers["/_commons/fridge/library"] = () => new Promise((resolve) => { arrive = resolve; });
    await open();
    await act(async () => void window.dispatchEvent(new Event(SIGNED_OUT_EVENT)));
    arrive(Response.json({ items: [library("canto-101")] }));
    await pass(50);
    expect(keptLibraries(USER)).toBeNull();
  });

  test("the list request itself rejects instead of looking empty", async () => {
    answers["/_commons/fridge/library"] = () => Response.json({}, { status: 403 });
    await expect(fridgeApi.library()).rejects.toMatchObject({ status: 403 });
  });
});

describe("Start today", () => {
  const slow = {
    "the Fridge list": () => { answers["/_commons/fridge/library"] = hang; },
    "the ticket": () => { answers[`/_commons/fridge/library/${WATCH_FEED_LABEL}/ticket`] = hang; },
    "feed.json": () => { answers[`${FILES}feed.json`] = hang; },
    "thawing files": () => { answers[`${FILES}feed.json`] = () => new Response("", { status: 503 }); },
  };

  test.each(Object.entries(slow))("works within 1.5 seconds while %s hangs", async (_, stall) => {
    answers["/_commons/fridge/library"] = () => Response.json({ items: [library(WATCH_FEED_LABEL)] });
    stall();
    await open();
    expect(button("Start today")?.disabled).toBe(true);
    await pass(1_500);
    expect(button("Start today")?.disabled).toBe(false);
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Your Fridge is slow today");
    expect(savedBites()).toBeNull();
    await act(async () => button("Start today")?.click());
    expect(container.querySelector(".tb")).toBeTruthy();
    expect(savedBites()).not.toBeNull();
  });

  test("stops waiting for the feed after 20 seconds and offers another try", async () => {
    answers["/_commons/fridge/library"] = () => Response.json({ items: [library(WATCH_FEED_LABEL)] });
    answers[`${FILES}feed.json`] = hang;
    await open();
    await pass(20_100);
    expect(container.textContent).toContain("Some of your Fridge did not load");
    answers[`${FILES}feed.json`] = () => Response.json(feedFixture);
    await act(async () => button("Try again")?.click());
    await pass(100);
    expect(container.textContent).not.toContain("Some of your Fridge did not load");
  });

  test("swaps in the library's bites if they arrive before one is played", async () => {
    let arrive: (response: Response) => void = () => undefined;
    answers["/_commons/fridge/library"] = () => Response.json({ items: [library(WATCH_FEED_LABEL)] });
    answers[`${FILES}bites.json`] = () => new Promise((resolve) => { arrive = resolve; });
    await open();
    await pass(1_500);
    expect(savedBites()).toBeNull();
    arrive(Response.json(bitesFixture));
    await pass(50);
    const ids = JSON.parse(savedBites() ?? "{}").bites.map(({ biteId }: { biteId: string }) => biteId);
    expect(ids.some((id: string) => bitesFixture.bites.some((bite) => bite.id === id))).toBe(true);
  });

  test("a slow Fridge does not lock starter bites for the whole family until one is played", async () => {
    const family = {
      id: TABLE, name: "Sunday", tz: "UTC", createdBy: USER, createdAt: "2026-12-20T00:00:00Z", day: "2026-12-27", bites: [], completions: [],
      members: [{ userId: USER, seat: 1, displayName: "Me", avatarId: "red-panda", joinedAt: "2026-12-20T00:00:00Z" }],
    };
    answers["/api/sprout/tables"] = () => Response.json({ tables: [{ id: TABLE, name: "Sunday", tz: "UTC", joinedAt: "2026-12-20T00:00:00Z" }] });
    answers[`/api/sprout/tables/${TABLE}`] = () => Response.json(family);
    answers[`/api/sprout/tables/${TABLE}/bites`] = () => Response.json(family);
    answers["/_commons/fridge/library"] = hang;
    await open();
    await pass(1_500);
    expect(button("Start today")?.disabled).toBe(false);
    expect(requests).not.toContain(`/api/sprout/tables/${TABLE}/bites`);
    await act(async () => button("Start today")?.click());
    expect(requests.filter((path) => path === `/api/sprout/tables/${TABLE}/bites`)).toHaveLength(1);
  });
});

describe("time limits", () => {
  test.each([
    ["any file", 60_000, () => fetchFridgeJson("lib", "a.json")],
    ["the catalog", 45_000, () => loadFridgeCatalog("lib")],
  ])("%s gives up in time when Fridge never answers", async (_, limit, load) => {
    answers["/_commons/fridge/library/lib/ticket"] = () => Response.json({ base_url: FILES, expires_at: "2099-01-01T00:00:00Z" });
    answers["/_commons/fridge/library/lib/warm"] = () => Response.json({ items: [] });
    answers[`${FILES}a.json`] = hang;
    answers[`${FILES}catalog.json`] = hang;
    const settled = vi.fn();
    load().catch(settled);
    await vi.advanceTimersByTimeAsync(limit);
    expect(settled).toHaveBeenCalledTimes(1);
  });
});

describe("boot", () => {
  test("Home opens from state alone, and nothing else can blank it", async () => {
    await open();
    expect(container.textContent).toContain("Today's 3 bites");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    const own = requests.filter((path) => path.startsWith("/api/"));
    expect(own[0]).toBe("/api/sprout/state");
    expect(own.filter((path) => /release|open-bank|phrase-packs|user-prefs|health/.test(path))).toEqual([]);
  });

  test("Practice says when its data did not load, and loads it on another try", async () => {
    await open({ tab: "library", section: "practice" });
    await pass(1_500);
    expect(container.textContent).toContain("Some of this page did not load");
    answers["/api/sprout/phrase-packs"] = () => Response.json({ license: "", packs: [] });
    answers["/api/sprout/open-bank"] = () => Response.json({ license: "", minimal_pairs: { cantonese: [], mandarin: [] }, learn_shelf: [] });
    await act(async () => button("Try again")?.click());
    await pass(0);
    expect(container.textContent).not.toContain("Some of this page did not load");
  });

  test("Words shows the first cards at once and the rest when they load", async () => {
    state.ear_cards = [card("a", "早晨")];
    state.stats.total_cards = 2;
    await open({ tab: "words", section: "courses" });
    expect(container.textContent).toContain("早晨");
    expect(container.textContent).toContain("Some of your words did not load");
    answers["/api/sprout/cards"] = () => Response.json({ cards: [card("a", "早晨"), card("b", "唔該")], next: null });
    await act(async () => button("Try again")?.click());
    await pass(0);
    expect(container.textContent).toContain("唔該");
    expect(container.textContent).not.toContain("Some of your words did not load");
  });
});
