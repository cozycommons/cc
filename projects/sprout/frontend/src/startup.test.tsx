import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../src/contracts/defaults.ts";
import type { FridgeLibraryItem } from "./api";
import { clearFridgeDataCache, fetchOptionalFridgeJson } from "./fridgeData";
import { forgetKept, keepLibraries, keptJson, keptLibraries } from "./fridgeKeep";
import { lazyView } from "./lazyView";
import SproutApp from "./SproutApp";
import { SIGNED_OUT_EVENT } from "./steady";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const user = "10000000-0000-4000-8000-00000000000a";
const library = (label: string, id: string): FridgeLibraryItem => ({
  library_id: id, label, kind: "media", entry: "", app: "sprout", member_count: 1, bytes: 1, published_at: "2026-12-20T00:00:00Z",
});
const state = {
  user_id: user,
  user_prefs: { ...defaultUserPrefs, onboarding_completed: true },
  prefs: { primary_lane: "cantonese", bridge_visible: true, script_mode: "traditional", local_plugin_url: "", updated_at: "" },
  level_profiles: {}, ear_cards: [], tutor_sessions: [], completed_lessons: [],
  stats: { total_cards: 0, due_cards: 0, mastered_cards: 0, total_reviews: 0, personal_corpus_count: 0, open_phrase_packs: 0 },
};

let container: HTMLDivElement;
let root: Root;
let files: Map<string, Response>;
let listing: () => Promise<Response>;

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearFridgeDataCache();
  files = new Map();
  const cache = {
    match: async (url: string) => files.get(url)?.clone(),
    put: async (url: string, response: Response) => void files.set(url, response),
    keys: async () => [...files.keys()].map((url) => ({ url })),
    delete: async (url: string) => files.delete(url),
  };
  vi.stubGlobal("caches", { open: async () => cache, delete: async () => files.clear() });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/state")) return Response.json(state);
    if (url.endsWith("/phrase-packs")) return Response.json({ license: "", packs: [] });
    if (url.endsWith("/open-bank")) return Response.json({ license: "", minimal_pairs: { cantonese: [], mandarin: [] }, learn_shelf: [] });
    if (url.endsWith("/fridge/library")) return listing();
    if (url.endsWith("/tables")) return Response.json({ tables: [] });
    if (url.endsWith("/graph/progress")) return Response.json({ nodes: [] });
    return new Response("Not Found", { status: 404 });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const open = async () => {
  await act(async () => root.render(<SproutApp />));
  await act(async () => void (await vi.dynamicImportSettled()));
};
const start = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Start today");

test("Home shows while the Fridge list is still on its way, and waits for it before picking bites", async () => {
  let arrive: (response: Response) => void = () => undefined;
  listing = () => new Promise((resolve) => { arrive = resolve; });
  await open();
  expect(container.textContent).toContain("Today's 3 bites");
  expect(start()?.disabled).toBe(true);

  await act(async () => arrive(Response.json({ items: [] })));
  expect(start()?.disabled).toBe(false);
});

test("the next visit starts from the kept list, and survives a list that does not load", async () => {
  keepLibraries(user, []);
  listing = async () => new Response("Forbidden", { status: 403 });
  await open();
  expect(start()?.disabled).toBe(false);
});

test("signing out forgets the learner's values and the kept list and files", async () => {
  listing = async () => Response.json({ items: [library("sprout-corpus", "lib-1")] });
  await open();
  await keptJson("lib-1", "feed.json", async () => ({ clips: [] }));
  expect(keptLibraries(user)).toHaveLength(1);
  expect(files.size).toBe(1);
  const preference = `sprout:${user}:journey-view`;
  window.localStorage.setItem(preference, "detailed");

  await act(async () => void window.dispatchEvent(new Event(SIGNED_OUT_EVENT)));
  expect(window.localStorage.getItem(preference)).toBeNull();
  expect(keptLibraries(user)).toBeNull();
  expect(files.size).toBe(0);
});

test("a published file is downloaded once, until its library leaves the list", async () => {
  const load = vi.fn(async () => ({ bites: [1] }));
  await keptJson("lib-1", "bites.json", load);
  expect(await keptJson("lib-1", "bites.json", load)).toEqual({ bites: [1] });
  expect(load).toHaveBeenCalledTimes(1);

  keepLibraries(user, [library("sprout-watch-feed", "lib-2")]);
  await vi.waitFor(() => expect(files.size).toBe(0));
  forgetKept();
  expect(keptLibraries(user)).toBeNull();
});

test("a file that fails to download is not kept", async () => {
  await expect(keptJson("lib-1", "feed.json", async () => { throw new Error("busy"); })).rejects.toThrow("busy");
  expect(files.size).toBe(0);
});

test("an optional file the library does not list ends as missing instead of being retried", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/ticket")) return Response.json({ base_url: "https://files.example/", expires_at: "2099-01-01T00:00:00Z" });
    if (url.includes("/members")) return Response.json({ members: [], next: null });
    return new Response("Busy", { status: 503 });
  }));
  expect(await fetchOptionalFridgeJson("lib-1", "graph.json")).toBeNull();
});

test("a view that has loaded shows without a placeholder", async () => {
  const View = lazyView(async () => () => <p>Loaded</p>);
  await View.preload();
  await act(async () => root.render(<View />));
  expect(container.textContent).toBe("Loaded");
});
