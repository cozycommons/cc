import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import fixture from "../../../tests/fixtures/curriculum.json";
import spanish from "../../../tests/fixtures/curriculum-spanish.json";
import { CurriculumManifest } from "../../../src/contracts/curriculum.ts";
import type { FridgeLibraryItem } from "../api";
import { clearFridgeDataCache } from "../fridgeData";
import { forgetKept, keepLibraries, setKeeper } from "../fridgeKeep";
import { CurriculumShelf } from "./CurriculumShelf";
import { loadCurriculum, screensOf } from "./load";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const library = (library_id: string): FridgeLibraryItem => ({
  library_id, label: "sprout-curriculum", kind: "media", entry: "", app: "sprout", member_count: 1, bytes: 1, published_at: "2026-12-24T00:00:00Z",
});
const files = new Map<string, Response>();
let served: Record<string, unknown>;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  clearFridgeDataCache();
  files.clear();
  served = { one: fixture };
  vi.stubGlobal("caches", {
    delete: async () => files.clear(),
    open: async () => ({
      match: async (url: string) => files.get(url)?.clone(),
      put: async (url: string, response: Response) => void files.set(url, response),
      keys: async () => [...files.keys()].map((url) => ({ url })),
      delete: async (url: string) => files.delete(url),
    }),
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const ticket = url.match(/library\/([^/]+)\/ticket/);
    if (ticket) return Response.json({ base_url: `https://files.example/${ticket[1]}/`, expires_at: "2099-01-01T00:00:00Z" });
    const file = url.match(/files\.example\/([^/]+)\/curriculum\.json/);
    return file && served[file[1]] ? Response.json(served[file[1]]) : new Response("Not Found", { status: 404 });
  }));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

test("a broken package is refused, is never kept, and leaves the last working one in place", async () => {
  expect(await loadCurriculum(library("one"), "u1")).toMatchObject({ stale: false, curriculum: { id: "starter-stall" } });
  for (const [id, broken] of Object.entries({
    text: "not a package", empty: {}, link: { ...fixture, dialogues: [{ ...fixture.dialogues[0], start: "gone" }] },
  })) {
    served[id] = broken;
    keepLibraries("u1", [library(id)]);
    await vi.waitFor(() => expect([...files.keys()].some((url) => url.includes("/_kept/one/"))).toBe(false));
    expect(await loadCurriculum(library(id), "u1"), id).toMatchObject({ stale: true, libraryId: "one", curriculum: { id: "starter-stall" } });
    expect([...files.keys()].some((url) => url.includes(`/_kept/${id}/`)), id).toBe(false);
  }
  keepLibraries("u1", []);
  await vi.waitFor(() => expect(files.size).toBe(0));
  await expect(loadCurriculum(library("link"), "u1")).rejects.toThrow();
});

test("a Spanish package loads and plays with its own language and no speaking check", async () => {
  served.cafe = spanish;
  expect(await loadCurriculum(library("cafe"), "u1")).toMatchObject({ stale: false, curriculum: { id: "starter-cafe", language: { code: "es-MX" } } });
  await act(async () => root.render(<CurriculumShelf library={library("cafe")} userId="u1" completedLessons={[]} onToggleLessonDone={async () => {}} onShadow={() => {}} />));
  await vi.waitFor(() => expect(container.textContent).toContain("Order a coffee"));
  await act(async () => [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Order a coffee"))!.click());
  const line = container.querySelector("strong[lang='es-MX']")!;
  expect([line.textContent, line.getAttribute("dir")]).toEqual(["Un café, por favor.", "ltr"]);
  expect(container.textContent).not.toContain("Say it");
});

test("a second account on the same browser never gets the first account's lessons", async () => {
  await loadCurriculum(library("one"), "u1");
  await expect(loadCurriculum(library("two"), "u2")).rejects.toThrow();
  await expect(loadCurriculum(library("two"), null)).rejects.toThrow();
  expect(await loadCurriculum(library("two"), "u1")).toMatchObject({ stale: true });
  keepLibraries("u2", [library("two")]);
  await vi.waitFor(() => expect(files.size).toBe(0));
  await expect(loadCurriculum(library("two"), "u1")).rejects.toThrow();
});

test.each([["sign-out", forgetKept], ["an account switch", () => setKeeper("u2")]])("lessons that arrive after %s are not kept", async (_, leave) => {
  setKeeper("u1");
  const online = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input) => {
    if (String(input).endsWith("curriculum.json")) leave();
    return online(input);
  });
  await loadCurriculum(library("one"), "u1");
  expect([...files.keys()]).toEqual([]);
});

const button = (name: string) =>
  [...container.querySelectorAll("button")].find((entry) => (entry.getAttribute("aria-label") ?? entry.textContent ?? "").trim().startsWith(name));
const click = async (name: string) => {
  expect(button(name), name).toBeTruthy();
  await act(async () => button(name)!.click());
};
const onDone = vi.fn(async () => {});
const onShadow = vi.fn();
const show = async (id: string) => {
  await act(async () => root.render(<CurriculumShelf userId="u1" library={library(id)} completedLessons={[]} onToggleLessonDone={onDone} onShadow={onShadow} />));
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(container.textContent).not.toContain("Loading your lessons");
  });
};

test("a lesson goes from phrases through a branching talk to a roleplay", async () => {
  await show("one");
  await click("Buy some fruit");
  await click("Say it");
  expect(onShadow.mock.calls[0][0]).toMatchObject({ lane: "mandarin", text: "我要一個", audio: { ref: { label: "sprout-curriculum" } } });
  expect(button("Play I'd like one")).toBeTruthy();
  await click("Continue");
  await click("我先看一看");
  expect(container.textContent).toContain("Sure, take your time.");
  await click("Go on");
  await click("我要買蘋果");
  expect(button("Start over")).toBeTruthy();
  await click("Continue");
  expect(container.textContent).not.toContain("我要一包橘子");
  await click("Show the line");
  expect(container.textContent).toContain("我要一包橘子");
  await click("Finish lesson");
  expect(onDone).toHaveBeenCalledWith("starter-stall/buy-fruit", "starter-stall", true);
});

test("older lessons play and score with the audio of the library they came from", async () => {
  await loadCurriculum(library("one"), "u1");
  await show("two");
  expect(container.textContent).toContain("these are the last ones that did");
  await click("Buy some fruit");
  await click("Say it");
  expect(onShadow.mock.lastCall![0]).toMatchObject({ audio: { libraryId: "one" } });
  vi.mocked(fetch).mockClear();
  clearFridgeDataCache();
  await click("Play I'd like one");
  await vi.waitFor(() => expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/ticket"))).toEqual([expect.stringContaining("/one/")]));
});

test("a language Sprout cannot score has lessons and no speaking checks", async () => {
  const phrase = { id: "hola", text: "¡Hola!", english: "Hello!", audio: null };
  served.es = {
    ...fixture, id: "es-hello", language: { code: "es-MX", name: "Mexican Spanish", reading: "none" }, dialogues: [], roleplays: [],
    phrasePacks: [{ ...fixture.phrasePacks[0], phrases: [phrase] }],
    lessons: [{ ...fixture.lessons[0], steps: [fixture.lessons[0].steps[0]] }],
  };
  expect(screensOf(CurriculumManifest.parse(served.es), "buy-fruit").map(({ kind }) => kind)).toEqual(["phrases"]);
  await show("es");
  await click("Buy some fruit");
  expect(container.querySelector('[lang="es-MX"]')?.textContent).toBe("¡Hola!");
  expect(button("Say it")).toBeUndefined();
});
