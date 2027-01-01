import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import feedFixture from "../../tests/fixtures/feed.json";
import bitesFixture from "../../tests/fixtures/bites.json";
import graphFixture from "../../tests/fixtures/graph.json";
import { defaultUserPrefs } from "../../src/contracts/defaults.ts";
import { sproutApi, type EarCard, type FridgeLibraryItem } from "./api";
import { clearFridgeDataCache, fetchFridgeJson, loadFridgeCatalog } from "./fridgeData";
import { keepLibraries, keptJson, keptLibraries } from "./fridgeKeep";
import { clearPublished } from "./graph/feed";
import { learnerStorage } from "./learnerStorage";
import { WATCH_FEED_LABEL } from "./libraries";
import { savePlace, type Place } from "./navigation";
import { starterBites } from "./table/openBites";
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
const card = (canto_trad: string): EarCard => ({
  id: "a", source_kind: "custom", source_id: "", pack_id: "", canto_trad, canto_jyutping: "", mando_trad: "", mando_pinyin: "",
  english: "Meaning", bridge_note: "", stability: 1, difficulty: 5, reps: 0, lapses: 0, due_at: 0, last_reviewed_at: null,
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
  vi.restoreAllMocks();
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
    ["an empty item", () => Response.json({ items: [{}] })],
    ["a missing item", () => Response.json({ items: [null] })],
    ["one bad item among good ones", () => Response.json({ items: [library("canto-101"), { ...library("x"), library_id: " " }] })],
    ["an item with no date", () => Response.json({ items: [{ ...library("canto-101"), published_at: null }] })],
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
    expect(bitesFixture.bites.some(({ title }) => container.textContent?.includes(title))).toBe(true);
    expect(savedBites()).toBeNull();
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

  test("a malformed list cannot be saved or prune files, and a malformed saved one is ignored", async () => {
    await keptJson("lib-1", "feed.json", async () => feedFixture);
    keepLibraries(USER, [library("canto-101", "lib-1")]);
    keepLibraries(USER, [{} as FridgeLibraryItem]);
    await pass(0);
    expect(keptLibraries(USER)).toHaveLength(1);
    expect(kept.size).toBe(1);
    window.localStorage.setItem(`sprout:libraries:${USER}`, "[{}]");
    expect(keptLibraries(USER)).toBeNull();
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
});

describe("a family's bites", () => {
  const bitesPath = `/api/sprout/tables/${TABLE}/bites`;
  const family = {
    id: TABLE, name: "Sunday", tz: "UTC", createdBy: USER, createdAt: "2026-12-20T00:00:00Z", day: "2026-12-27",
    bites: [] as { slot: number; biteId: string; title: string }[], completions: [],
    members: [{ userId: USER, seat: 1, displayName: "Me", avatarId: "red-panda", joinedAt: "2026-12-20T00:00:00Z" }],
  };
  const locks = () => requests.filter((path) => path === bitesPath).length;
  const offered = () => [...container.querySelectorAll(".jn-bite")].map((entry) => entry.textContent ?? "");

  beforeEach(() => {
    answers["/api/sprout/tables"] = () => Response.json({ tables: [{ id: TABLE, name: "Sunday", tz: "UTC", joinedAt: "2026-12-20T00:00:00Z" }] });
    answers[`/api/sprout/tables/${TABLE}`] = () => Response.json(family);
    answers["/_commons/fridge/library"] = hang;
  });

  test("play only after the lock is confirmed, and play the bite that won", async () => {
    let confirm: (response: Response) => void = () => undefined;
    answers[bitesPath] = () => new Promise((resolve) => { confirm = resolve; });
    await open();
    await pass(1_500);
    expect(locks()).toBe(0);
    const winner = starterBites.cantonese[0].find((bite) => !offered()[0].includes(bite.title))!;
    const won = [winner, starterBites.cantonese[1][0], starterBites.cantonese[2][0]].map(({ id, title }, i) => ({ slot: i + 1, biteId: id, title }));

    await act(async () => button("Start today")?.click());
    expect(container.querySelector(".tb")).toBeNull();
    expect(container.textContent).toContain("Opening your family's bites");
    await act(async () => button("Start today")?.click());
    expect(locks()).toBe(1);

    confirm(Response.json({ ...family, bites: won }));
    await pass(50);
    expect(container.querySelector(".tb")?.textContent).toContain(winner.title);
  });

  test.each([
    ["fails", () => Response.json({ detail: "Busy" }, { status: 503 })],
    ["never answers", hang],
  ])("do not play when the lock %s, and can be tried again", async (_, answer) => {
    answers[bitesPath] = answer;
    await open();
    await pass(1_500);
    await act(async () => button("Start today")?.click());
    await pass(10_100);
    expect(container.querySelector(".tb")).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("could not be opened");
    const before = locks();
    await act(async () => button("Start today")?.click());
    expect(locks()).toBe(before + 1);
  });

  test.each([
    ["feed.json", `${FILES}feed.json`, 500],
    ["bites.json", `${FILES}bites.json`, 500],
    ["graph.json", `${FILES}graph.json`, 500],
    ["a failing list", "/_commons/fridge/library", 503],
    ["a missing list", "/_commons/fridge/library", 404],
    ["a slow list", "/_commons/fridge/library", null],
  ])("are not locked to starter bites by %s until one is played, even with an empty kept list", async (_, path, status) => {
    keepLibraries(USER, []);
    answers["/_commons/fridge/library"] = () => Response.json({ items: [library(WATCH_FEED_LABEL)] });
    answers[path] = () => (status ? new Response("", { status }) : hang());
    answers[bitesPath] = () => Response.json(family);
    await open();
    await pass(30_000);
    expect(locks()).toBe(0);
    expect(button("Start today")?.disabled).toBe(false);
    await act(async () => button("Start today")?.click());
    expect(locks()).toBe(1);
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
  test.each([
    ["a sign-in that cannot be checked", () => new Response("Service Unavailable", { status: 503, headers: { "Retry-After": "5" } })],
    ["no answer at all", hang],
    ["a dropped connection", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("%s keeps everything saved, says so, and recovers on its own", async (_, answer) => {
    keepLibraries(USER, [library(WATCH_FEED_LABEL)]);
    await keptJson(WATCH_FEED_LABEL, "feed.json", async () => feedFixture);
    answers["/api/sprout/state"] = answer;
    await open();
    await pass(10_100);
    expect(container.textContent).toContain("Sprout is taking a moment");
    expect(container.textContent).not.toContain("Sign in");
    expect(keptLibraries(USER)).toHaveLength(1);
    expect(kept.size).toBe(1);
    answers["/api/sprout/state"] = () => Response.json(state);
    await pass(30_000);
    expect(container.textContent).toContain("Today's 3 bites");
  });

  test("only a confirmed sign-out forgets what is saved", async () => {
    keepLibraries(USER, [library(WATCH_FEED_LABEL)]);
    answers["/api/sprout/state"] = () => Response.json({ detail: "Authentication required" }, { status: 401 });
    await open();
    expect(keptLibraries(USER)).toBeNull();
  });

  test.each(["the first try", "a retry"])("a sign-out while %s is open is final", async (attempt) => {
    const stateRequests = () => requests.filter((path) => path === "/api/sprout/state").length;
    const preference = `sprout:${USER}:journey-view`;
    if (attempt === "a retry") {
      answers["/api/sprout/state"] = () => new Response("Service Unavailable", { status: 503, headers: { "Retry-After": "5" } });
      await open();
    }
    let arrive: (response: Response) => void = () => undefined;
    answers["/api/sprout/state"] = () => new Promise((resolve) => { arrive = resolve; });
    if (attempt === "a retry") await act(async () => void window.dispatchEvent(new Event("online")));
    else await open();

    answers["/api/sprout/phrase-packs"] = () => Response.json({ detail: "Authentication required" }, { status: 401 });
    await act(async () => void (await sproutApi.phrasePacks().catch(() => undefined)));
    expect(container.querySelector(".sp-auth-card h1 img[alt='']")?.getAttribute("src")).toBe("/sprout.svg");
    expect(container.textContent).toContain("Sign in with Cozy Commons");
    const setLearner = vi.spyOn(learnerStorage, "setLearner");
    arrive(Response.json(state));
    await pass(50);

    expect(setLearner).not.toHaveBeenCalled();
    learnerStorage.setItem(preference, "late");
    expect(window.localStorage.getItem(preference)).toBeNull();
    expect(keptLibraries(USER)).toBeNull();
    expect(container.textContent).toContain("Sign in with Cozy Commons");
    const before = stateRequests();
    await act(async () => void window.dispatchEvent(new Event("online")));
    await pass(30_000);
    expect(stateRequests()).toBe(before);
  });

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

  test("Words never says you are caught up while cards are missing", async () => {
    let arrive: (response: Response) => void = () => undefined;
    const later = { ...card("早晨"), due_at: Date.now() + 86_400_000 };
    state.ear_cards = [later];
    state.stats.total_cards = 2;
    answers["/api/sprout/cards"] = () => new Promise((resolve) => { arrive = resolve; });
    await open({ tab: "words", section: "courses" });
    expect(container.textContent).toContain("早晨");
    expect(container.textContent).toContain("Loading the rest of your words");
    expect(container.textContent).not.toContain("all caught up");

    arrive(Response.json({}, { status: 500 }));
    await pass(50);
    expect(container.textContent).toContain("Some of your words did not load");
    expect(container.textContent).not.toContain("all caught up");

    answers["/api/sprout/cards"] = () => Response.json({ cards: [later, { ...later, id: "b", canto_trad: "唔該" }], next: null });
    await act(async () => button("Try again")?.click());
    await pass(50);
    expect(container.textContent).toContain("You're all caught up");
    expect(container.textContent).toContain("唔該");
  });
});
