import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { FridgeLibraryItem } from "../api";
import { clearFridgeDataCache, parseFridgeCatalog } from "../fridgeData";
import { learnerStorage } from "../learnerStorage";
import { teachesLanguage } from "../original/courses";
import type { CatalogDrill } from "../roadmapModel";
import type { ShadowRequest } from "../shell";
import { heardSyllables, parseDrill } from "./drill";
import { LessonDrill } from "./LessonDrill";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const tea = { id: "tea", text: "她在喝綠茶。", simplified: "她在喝绿茶。", reading: "tā zài hē lǜ chá", english: "She is drinking green tea.", audio: "audio/tea.mp3", voice: "coach", ms: 1800 };
const rain = { id: "rain", text: "今天下雨", reading: "jīn tiān xià yǔ", english: "It is raining today.", audio: "audio/rain.mp3", voice: "made", ms: 1500 };
const library: FridgeLibraryItem = { library_id: "lessons", label: "sprout-lessons", kind: "media", entry: "", app: "sprout", member_count: 1, bytes: 1, published_at: "2026-12-25T00:00:00Z" };
const pointer = (kind: CatalogDrill["kind"]): CatalogDrill => ({ kind, fridgeLabel: "sprout-lessons", fridgePath: "one.json", items: 2 });

let container: HTMLDivElement;
let root: Root;
const play = vi.fn(async () => undefined);

beforeEach(() => {
  window.localStorage.clear();
  learnerStorage.setLearner("u");
  clearFridgeDataCache();
  play.mockClear();
  vi.stubGlobal("Audio", class { src = ""; playbackRate = 1; onended = null; play = play; pause = vi.fn(); });
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:line", revokeObjectURL: vi.fn() }));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function show(kind: CatalogDrill["kind"], payload: unknown, onShadow = vi.fn(), onFinished = vi.fn()) {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    if (input.includes("/ticket")) return Response.json({ base_url: "https://files.example/t/", expires_at: "2099-01-01T00:00:00Z" });
    if (input.endsWith("one.json")) return Response.json(payload);
    return new Response("sound");
  }));
  await act(async () =>
    root.render(<LessonDrill lessonId="one" drill={pointer(kind)} library={library} userId="u" onShadow={onShadow} onFinished={onFinished} />),
  );
  return { onShadow, onFinished };
}

const button = (name: string) => [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === name)!;
const press = (name: string) => act(async () => button(name).click());

async function type(value: string) {
  const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea")!;
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("typed answers count in Pinyin or either script, with or without tones and spaces", () => {
  const line = parseDrill({ kind: "listen", lines: [tea] });
  if (line.kind === "write") throw new Error("expected lines");
  const all = [true, true, true, true, true];
  for (const answer of ["tā zài hē lǜ chá", "ta1 zai4 he1 lü4 cha2", "tazaihelvcha", "Ta zai he lu: cha!", "她在喝綠茶", "他再喝绿茶", "tā zài hē lǜ chá".normalize("NFD")]) {
    expect(heardSyllables("mandarin", line.lines[0], answer), answer).toEqual(all);
  }
  expect(heardSyllables("mandarin", line.lines[0], "ta he cha")).toEqual([true, false, true, false, true]);
  expect(heardSyllables("mandarin", line.lines[0], "cha he ta")).toHaveLength(5);
  expect(heardSyllables("mandarin", line.lines[0], "")).toEqual([false, false, false, false, false]);
});

test("only words that sound the same count as heard", () => {
  const where = { text: "你在哪裡", simplified: "你在哪里", reading: "nǐ zài nǎ lǐ" };
  expect(heardSyllables("mandarin", where, "妳再哪裡")).toEqual([true, true, true, true]);
  expect(heardSyllables("mandarin", where, "你在那裡")).toEqual([true, true, false, true]);
  const work = { text: "做嘢", simplified: "做嘢", reading: "zou6 je5" };
  expect(heardSyllables("cantonese", work, "作嘢")).toEqual([false, true]);
  expect(heardSyllables("cantonese", work, "做嘢")).toEqual([true, true]);
});

test("a lesson with practice is a lesson, and an unsafe or unknown pointer is dropped", () => {
  const lesson = (drill: unknown) => {
    const { courses } = parseFridgeCatalog({ courses: [{ id: "c", title: "C", fridgeLabel: "sprout-c", lessons: [{ id: "l", title: "Listening 1", drill }] }] });
    return courses[0].lessons[0];
  };
  expect(lesson(pointer("listen")).drill).toEqual(pointer("listen"));
  expect(teachesLanguage(lesson(pointer("listen")))).toBe(true);
  for (const bad of [undefined, { ...pointer("say"), kind: "quiz" }, { ...pointer("say"), fridgePath: "../x.json" }]) {
    expect(lesson(bad).drill).toBeUndefined();
    expect(teachesLanguage(lesson(bad))).toBe(false);
  }
  expect(() => parseDrill({ kind: "listen", lines: [{ ...tea, audio: "/etc/x" }] })).toThrow();
});

test("listening keeps the answer hidden, marks what was missed, and offers those again", async () => {
  const { onFinished } = await show("listen", { kind: "listen", lane: "mandarin", lines: [tea, rain] });
  expect(container.textContent).toContain("Sentence 1 of 2");
  expect(container.textContent).not.toContain(tea.english);
  expect(container.textContent).not.toContain("茶");

  await press("Play");
  expect(play).toHaveBeenCalledOnce();
  await type("ta zai he cha");
  await press("Check");
  expect(container.textContent).toContain("You caught 4 of 5");
  expect(container.querySelector('[data-missed="true"]')?.textContent).toContain("綠");
  expect(container.textContent).toContain(tea.english);

  await press("Next sentence");
  expect(play).toHaveBeenCalledTimes(2);
  expect(onFinished).not.toHaveBeenCalled();
  await type("jintian xiayu");
  await press("Check");
  expect(container.textContent).toContain("You caught all of it");
  expect(onFinished).toHaveBeenCalledOnce();

  await press("Finish");
  expect(container.textContent).toContain("You caught 1 of 2");
  await press("Try the 1 you missed");
  expect(container.textContent).toContain("Sentence 1 of 2");
  expect(container.textContent).not.toContain(tea.english);
});

test("saying a line opens the speaking coach with the coach recording and ticks it when it passes", async () => {
  const { onShadow, onFinished } = await show("say", { kind: "say", lane: "mandarin", lines: [tea, rain] });
  expect(container.textContent?.match(/Computer voice/g)).toHaveLength(1);
  await press("Say it");
  const request: ShadowRequest = onShadow.mock.calls[0][0];
  expect(request).toMatchObject({ lane: "mandarin", text: tea.text, audio: { ref: { label: "sprout-lessons", path: "audio/tea.mp3" }, durationMs: 1800 } });
  expect(request.syllables.map(({ reading, tone }) => [reading, tone])).toEqual([["tā", 1], ["zài", 4], ["hē", 1], ["lǜ", 4], ["chá", 2]]);
  await act(async () => request.onResult?.({} as never, false));
  expect(container.textContent).not.toContain("Said");
  await act(async () => request.onResult?.({} as never, true));
  expect(container.textContent).toContain("Said");
  expect(onFinished).not.toHaveBeenCalled();
});

test("written sentences are kept for next time", async () => {
  await show("write", { kind: "write", lane: "mandarin", prompt: "Write 2 sentences with 都" });
  expect(container.textContent).toContain("Write 2 sentences with 都");
  await type("我們都去");
  await act(async () => root.unmount());
  root = createRoot(container);
  await show("write", { kind: "write", lane: "mandarin", prompt: "Write 2 sentences with 都" });
  expect(container.querySelector("textarea")!.value).toBe("我們都去");
});
