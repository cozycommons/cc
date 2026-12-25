import { readFileSync } from "node:fs";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import { WatchClipV3 } from "../../../src/contracts/watch.ts";
import type { UserPrefs } from "../../../src/contracts/words.ts";
import clipJson from "../../../tests/fixtures/clip.json";
import feedJson from "../../../tests/fixtures/feed.json";
import graphJson from "../../../tests/fixtures/graph.json";
import { clearFridgeDataCache } from "../fridgeData";
import { clearPublished } from "../graph/feed";
import type { ClipFocus } from "../shell";
import { WatchView, type WatchViewProps } from "./WatchView";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const css = readFileSync("frontend/src/watch/watch.css", "utf8");
const PAGE = 800;
const clipIds = ["egg-waffle-stand", "clip-b", "clip-c", "clip-d", "clip-e", "clip-f", "clip-g", "clip-h"];
const rename = <T,>(value: T, id: string): T => JSON.parse(JSON.stringify(value).replaceAll("egg-waffle-stand", id)) as T;
const clip = WatchClipV3.parse(clipJson);
const feed = { ...feedJson, clips: clipIds.map((id, index) => ({ ...rename(feedJson.clips[0], id), kidSafe: index < 2 })) };
const examples = {
  version: 1,
  entries: {
    "cantonese:鍾意:zung1 ji3": {
      total: 5,
      refs: [{ clipId: "clip-c", lineId: "l2", wordId: "l2w4", text: "原來你都鍾意㗎！", english: "You like them too!", audioPath: "clips/clip-c/line-l2.m4a" }],
    },
  },
};
const library = {
  library_id: "feed-lib", label: "sprout-watch-feed", kind: "media", entry: "", app: "sprout",
  member_count: 1, bytes: 1, published_at: "2026-12-20T00:00:00Z",
} as const;

interface MediaState {
  time: number;
  paused: boolean;
  muted: boolean;
  rate: number;
}

const media = new WeakMap<HTMLMediaElement, MediaState>();
const stateOf = (element: HTMLMediaElement): MediaState => {
  const state = media.get(element) ?? { time: 0, paused: true, muted: false, rate: 1 };
  media.set(element, state);
  return state;
};

let container: HTMLDivElement;
let root: Root;
let frames: FrameRequestCallback[];
let live: Set<string>;
let peak: number;
let played: HTMLMediaElement[];
let sounds: { src: string; time: number }[];
let writes: { method: string; path: string; body: unknown }[];
let warmed: string[];
let hidden: boolean;
let props: WatchViewProps;
let setFocus: (focus: ClipFocus | null) => void;
let setActive: (active: boolean) => void;

function mediaProperty<K extends keyof MediaState>(name: string, key: K) {
  Object.defineProperty(HTMLMediaElement.prototype, name, {
    configurable: true,
    get(this: HTMLMediaElement) { return stateOf(this)[key]; },
    set(this: HTMLMediaElement, value: MediaState[K]) { stateOf(this)[key] = value; },
  });
}

function Harness() {
  const [prefs, setPrefs] = useState<UserPrefs>(props.prefs);
  const [focus, updateFocus] = useState<ClipFocus | null>(props.focus);
  const [active, updateActive] = useState(props.active);
  setFocus = updateFocus;
  setActive = updateActive;
  return (
    <WatchView
      {...props}
      prefs={prefs}
      focus={focus}
      active={active}
      onPrefsChange={async (patch) => {
        await props.onPrefsChange(patch);
        setPrefs((now) => ({ ...now, ...patch, display_opts: { ...now.display_opts, ...patch.display_opts } }));
      }}
    />
  );
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
const tick = () => act(async () => { for (const frame of frames.splice(0)) frame(0); });
const videos = () => [...container.querySelectorAll("video")];
const current = () => container.querySelector<HTMLElement>('[data-current="true"]') as HTMLElement;
const currentVideo = () => {
  const position = String(clipIds.indexOf(current().dataset.clip ?? ""));
  return videos().find((video) => video.style.getPropertyValue("--wt-index") === position && video.hasAttribute("src")) as HTMLVideoElement;
};
const word = (id: string) => current().querySelector<HTMLElement>(`[data-word="${id}"]`) as HTMLElement;
const popover = () => container.querySelector<HTMLElement>('[data-testid="word-popover"]');
const button = (name: string, scope: HTMLElement = container) =>
  [...scope.querySelectorAll<HTMLElement>("button")].find((item) => (item.getAttribute("aria-label") ?? item.textContent) === name && !item.closest("[inert]")) as HTMLElement;
const click = async (element: HTMLElement) => {
  expect(element).toBeTruthy();
  await act(async () => element.click());
};
const seek = async (ms: number) => {
  currentVideo().currentTime = ms / 1000;
  await tick();
};
const scrollTo = async (pages: number) => {
  const scroller = container.querySelector<HTMLElement>('[data-testid="watch-feed"]') as HTMLElement;
  scroller.scrollTop = pages * PAGE;
  await act(async () => { scroller.dispatchEvent(new Event("scroll")); });
  await settle();
};
const render = async (overrides: Partial<WatchViewProps> = {}) => {
  props = { ...props, ...overrides };
  await act(async () => root.render(<Harness />));
  await settle();
  await settle();
};

beforeEach(() => {
  clearFridgeDataCache();
  clearPublished();
  frames = [];
  live = new Set();
  peak = 0;
  played = [];
  sounds = [];
  writes = [];
  warmed = [];
  hidden = false;
  if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
  Element.prototype.scrollIntoView ??= () => undefined;
  mediaProperty("currentTime", "time");
  mediaProperty("paused", "paused");
  mediaProperty("muted", "muted");
  mediaProperty("playbackRate", "rate");
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) {
    stateOf(this).paused = false;
    played.push(this);
    if (this instanceof HTMLAudioElement) sounds.push({ src: this.src, time: this.currentTime });
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    stateOf(this).paused = true;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("wt-slide") ? PAGE : 0;
  });
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => { frames = []; });
  let next = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
    const url = `blob:clip-${(next += 1)}`;
    live.add(url);
    peak = Math.max(peak, live.size);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => { live.delete(url); });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : null;
    if (url.startsWith("/api/") && init?.method) writes.push({ method: init.method, path: url, body });
    if (url.endsWith("/ticket")) return Response.json({ base_url: "https://files.example/c/", expires_at: "2099-01-01T00:00:00Z" });
    if (url.endsWith("/warm")) {
      warmed.push(...(body as { paths: string[] }).paths);
      return Response.json({ items: [] });
    }
    if (url.endsWith("/feed.json")) return Response.json(feed);
    if (url.includes("/members")) return new Response("Not Found", { status: 404 });
    if (url.endsWith("/graph.json")) return Response.json(graphJson);
    if (url.endsWith("/bites.json")) return new Response("Not Found", { status: 404 });
    if (url.endsWith("/examples.json")) return Response.json(examples);
    if (url.endsWith("/clip.json")) return Response.json(rename(clipJson, url.split("/").at(-2) ?? ""));
    if (url.endsWith("/scene.mp4")) return new Response("video");
    if (url === "/api/sprout/words" && init?.method === "POST") {
      const { english: _english, ...saved } = body as Record<string, unknown>;
      return Response.json({ ...saved, card_id: "card-1", created_at: "2026-12-24T00:00:00.000Z" });
    }
    if (url === "/api/sprout/words") return Response.json({ words: [], known: [], lines: [] });
    return Response.json({});
  }));
  props = {
    active: true, feedLibrary: library, level: null, focus: null, lane: "cantonese", userId: "u1", prefs: defaultUserPrefs,
    onOpenDisplay: vi.fn(), onOpenCourses: vi.fn(), onPrefsChange: vi.fn(async () => undefined), onOpenClip: vi.fn(),
    onOpenCourseLesson: vi.fn(), onShadow: vi.fn(), onStateChanged: vi.fn(async () => undefined),
  };
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const name of ["currentTime", "paused", "muted", "playbackRate"]) Reflect.deleteProperty(HTMLMediaElement.prototype, name);
});

describe("playback", () => {
  test("three videos start muted and one tap unlocks all of them", async () => {
    await render();
    expect(videos()).toHaveLength(3);
    expect(videos().every((video) => video.hasAttribute("playsinline"))).toBe(true);
    expect(currentVideo()).toMatchObject({ paused: false, muted: true });

    played = [];
    await click(button("Tap for sound"));
    expect(new Set(played)).toEqual(new Set(videos()));
    expect(videos().filter((video) => !video.paused)).toEqual([currentVideo()]);
    expect(currentVideo().muted).toBe(false);
    expect(button("Tap for sound")).toBeUndefined();

    await scrollTo(1);
    expect(current().dataset.clip).toBe("clip-b");
    expect(currentVideo()).toMatchObject({ paused: false, muted: false });
  });

  test("the outgoing clip is muted and paused as soon as the next one is 60% visible", async () => {
    await render();
    await click(button("Tap for sound"));
    const outgoing = currentVideo();
    await scrollTo(0.59);
    expect(outgoing).toMatchObject({ paused: false, muted: false });

    const scroller = container.querySelector('[data-testid="watch-feed"]') as HTMLElement;
    scroller.scrollTop = 0.6 * PAGE;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
      expect(outgoing).toMatchObject({ paused: true, muted: true });
    });
    expect(currentVideo()).not.toBe(outgoing);
    await settle();
  });

  test("hiding the page or leaving the tab silences every video, and coming back resumes", async () => {
    await render();
    await click(button("Tap for sound"));
    const silent = () => videos().every((video) => video.paused && video.muted);

    hidden = true;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      expect(silent()).toBe(true);
    });
    expect(silent()).toBe(true);
    hidden = false;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(currentVideo()).toMatchObject({ paused: false, muted: false });

    await act(async () => setActive(false));
    expect(silent()).toBe(true);
    await act(async () => setActive(true));
    expect(currentVideo()).toMatchObject({ paused: false, muted: false });
  });

  test("never holds more than four blobs and warms the next five clips", async () => {
    await render();
    for (let index = 1; index <= 5; index += 1) {
      expect(warmed).toContain(`clips/${clipIds[index]}/scene.mp4`);
    }
    for (const page of [1, 2, 3, 4, 5, 6, 7, 6, 5]) {
      await scrollTo(page);
      expect(live.size).toBeLessThanOrEqual(4);
      expect(live.has(currentVideo().getAttribute("src") ?? "")).toBe(true);
    }
    expect(peak).toBe(4);
    await act(async () => root.render(null));
    expect(live.size).toBe(0);
  });

  test("a new speed applies without pausing", async () => {
    await render();
    await click(button("Speed 1×"));
    await settle();
    expect(currentVideo().paused).toBe(false);
    await click([...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((item) => item.textContent === "0.5×") as HTMLElement);
    expect(currentVideo()).toMatchObject({ paused: false, playbackRate: 0.5 });
  });

  test("looping returns to the start of the line until it is turned off", async () => {
    await render();
    await seek(2800);
    await click(button("Loop this line"));
    await seek(4150);
    expect(currentVideo().currentTime).toBe(2.7);
    await click(button("Loop this line"));
    await seek(4700);
    expect(currentVideo().currentTime).toBe(4.7);
  });
});

describe("transcript", () => {
  test("words light up as the video reaches them, in a three-line window", async () => {
    await render();
    await seek(3550);
    const lines = [...current().querySelectorAll<HTMLElement>(".wt-line")];
    expect(lines.map((line) => [line.dataset.position, line.dataset.line])).toEqual([["prev", "l1"], ["active", "l2"], ["next", "l3"]]);
    expect([...lines[1].querySelectorAll<HTMLElement>(".wt-word")].map((item) => item.dataset.lit)).toEqual(["true", "true", "true", "true", "false"]);
  });

  test("only the word being spoken is gold", async () => {
    const gold = () => [...current().querySelectorAll<HTMLElement>("[data-now]")].map((item) => item.dataset.word);
    await render();
    expect(gold()).toEqual([]);
    await seek(500);
    expect(gold()).toEqual(["l1w1"]);
    await seek(900);
    expect(gold()).toEqual(["l1w2"]);
    expect(word("l1w1").dataset.lit).toBe("true");
    await seek(3550);
    expect(gold()).toEqual(["l2w4"]);
    expect(css).toMatch(/--wt-gold: #ffd84d;/);
    expect(css).toMatch(/\n\.wt-word\[data-now\] \{\s*color: var\(--wt-gold\);\s*text-shadow: var\(--wt-halo\);/);
  });

  test("Keep the whole line lit lights every word", async () => {
    await render({ prefs: { ...defaultUserPrefs, display_opts: { ...defaultUserPrefs.display_opts, wholeLineLit: true } } });
    expect([...current().querySelectorAll<HTMLElement>(".wt-word")].every((item) => item.dataset.lit === "true")).toBe(true);
    await seek(500);
    expect(current().querySelector("[data-now]")).toBeNull();
  });

  test("Aa hides readings without adding, removing or resizing anything", async () => {
    await render();
    const deck = () => current().querySelector(".wt-deck") as HTMLElement;
    const shape = () => deck().outerHTML.replace(/data-reading="\w+"/g, "");
    const before = shape();
    await click(button("Show readings"));
    expect(props.onPrefsChange).toHaveBeenLastCalledWith({ reading_mode: "hanzi" });
    expect(deck().querySelector(".tn-text")?.getAttribute("data-reading")).toBe("hanzi");
    expect(shape()).toBe(before);
    await click(button("Show readings"));
    expect(props.onPrefsChange).toHaveBeenLastCalledWith({ reading_mode: "both" });

    const readingRules = [...css.matchAll(/([^{}]*data-reading[^{}]*)\{([^}]*)\}/g)].map((rule) => rule[2]);
    expect(readingRules).toHaveLength(4);
    const allowed = /^\s*(display: block|visibility: hidden|font-size: max\(0\.5em, 12px\)|transform: [^;]+|border-bottom-color: [^;]+)\s*$/;
    for (const declaration of readingRules.join("").split(";").filter((part) => part.trim())) expect(declaration).toMatch(allowed);
  });

  test("Aa goes back to readings only for someone who reads that way", async () => {
    await render({ prefs: { ...defaultUserPrefs, reading_mode: "reading" } });
    await click(button("Show readings"));
    await click(button("Show readings"));
    expect(props.onPrefsChange).toHaveBeenLastCalledWith({ reading_mode: "reading" });
  });
});

describe("clip shape", () => {
  const measure = async (video: HTMLVideoElement, width: number, height: number) => {
    Object.defineProperty(video, "videoWidth", { configurable: true, value: width });
    Object.defineProperty(video, "videoHeight", { configurable: true, value: height });
    await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); });
  };
  const slide = (id: string) => container.querySelector<HTMLElement>(`[data-clip="${id}"]`) as HTMLElement;

  test("a tall video fills the stage and a wide one keeps the captions below it", async () => {
    await render();
    expect(current().dataset.orientation).toBe("landscape");
    expect(currentVideo().dataset.orientation).toBe("landscape");

    await measure(currentVideo(), 720, 1280);
    expect(current().dataset.orientation).toBe("portrait");
    expect(currentVideo().dataset.orientation).toBe("portrait");
    expect(slide("clip-b").dataset.orientation).toBe("landscape");

    await measure(currentVideo(), 1280, 720);
    expect(current().dataset.orientation).toBe("landscape");
  });

  test("clip.json sets the shape until the video is measured, and each clip keeps its own", async () => {
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (!String(input).endsWith("/clip-b/clip.json")) return answer(input, init);
      const tall = rename(clipJson, "clip-b");
      return Response.json({ ...tall, video: { ...tall.video, width: 720, height: 1280 } });
    });
    await render();
    expect([current(), slide("clip-b")].map((item) => item.dataset.orientation)).toEqual(["landscape", "portrait"]);
    await scrollTo(1);
    expect(current().dataset.clip).toBe("clip-b");
    expect(currentVideo().dataset.orientation).toBe("portrait");
    await measure(currentVideo(), 1280, 720);
    expect(current().dataset.orientation).toBe("landscape");
  });

  test("the source shows beside the clip title, but never twice", async () => {
    await render();
    expect(current().querySelector(".wt-source")?.textContent).toBe("Sample Street");
    const renamed = { ...feed, clips: feed.clips.map((item) => ({ ...item, show: { ...item.show, title: item.title } })) };
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      String(input).endsWith("/feed.json") ? Response.json(renamed) : answer(input, init));
    clearFridgeDataCache();
    await render({ feedLibrary: { ...library, library_id: "feed-lib-2" } });
    expect(current().querySelector(".wt-source")).toBeNull();
    expect(current().querySelector("h2")?.textContent).toBe(clip.title);
  });
});

describe("word lookup", () => {
  test("a second word swaps the open popover in place and plays its own audio", async () => {
    await render();
    await seek(3000);
    await click(word("l2w4"));
    const opened = popover();
    expect(opened?.getAttribute("aria-label")).toBe("Look up 鍾意");
    expect(currentVideo().paused).toBe(true);
    expect(word("l2w4").dataset.picked).toBe("true");

    await click(word("l1w6"));
    expect(popover()).toBe(opened);
    expect(opened?.getAttribute("aria-label")).toBe("Look up 雞蛋仔");
    expect(opened?.textContent).toContain("egg waffle");
    expect(container.querySelectorAll("[data-picked]")).toHaveLength(1);
    expect(currentVideo().paused).toBe(true);
    const source = currentVideo().getAttribute("src");
    expect(sounds).toEqual([{ src: source, time: 3.47 }, { src: source, time: 1.57 }]);
  });

  test.each([
    ["the active line", "l2w4", 2.7],
    ["the next line", "l3w2", 2.7],
    ["the previous line", "l1w6", 0.4],
  ])("closing after a word in %s rewinds to a line start and plays", async (_place, id, start) => {
    await render();
    await seek(3650);
    await click(word(id));
    await click(button("Close word lookup"));
    expect(popover()).toBeNull();
    expect(currentVideo()).toMatchObject({ paused: false, currentTime: start });
  });

  test("Escape and a tap on the video also close it, and swiping away does", async () => {
    await render();
    await click(word("l1w1"));
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(popover()).toBeNull();
    await click(word("l1w1"));
    await click(button("Pause clip"));
    expect(popover()).toBeNull();
    expect(currentVideo().paused).toBe(false);
    await click(word("l1w1"));
    await scrollTo(1);
    expect(popover()).toBeNull();
    expect(currentVideo().paused).toBe(false);
  });

  test("Characters appears for longer words only", async () => {
    await render();
    const tabs = () => [...(popover()?.querySelectorAll('[role="tab"]') ?? [])].map((tab) => tab.textContent);
    await click(word("l1w1"));
    expect(tabs()).toEqual(["Meaning", "Characters"]);
    await click(popover()?.querySelectorAll<HTMLElement>('[role="tab"]')[1] as HTMLElement);
    expect(popover()?.textContent).toContain("Also in 事實 真實");
    await click(word("l1w3"));
    expect(tabs()).toEqual(["Meaning"]);
    expect(popover()?.querySelector('[role="tab"]')?.getAttribute("aria-selected")).toBe("true");
    expect(popover()?.querySelector(".wt-meaning")?.textContent).toBe("really");
  });

  test("links a glue word to its lesson and shadows the line", async () => {
    await render();
    await click(word("l1w1"));
    await click(button("Learn from course", popover()!));
    expect(props.onOpenCourseLesson).toHaveBeenCalledWith(expect.objectContaining({ lessonId: "lesson-example" }));
    await click(button("Shadow this line", popover()!));
    expect(props.onShadow).toHaveBeenCalledWith(expect.objectContaining({ text: clip.lines[0].text }));
    expect(popover()).toBeNull();
  });

  test("a glue word with no published lesson has no course button", async () => {
    await render();
    await seek(3000);
    await click(word("l2w1"));
    expect(button("Shadow this line", popover()!)).toBeTruthy();
    expect(button("Learn from course", popover()!)).toBeUndefined();
  });

  test("a pattern focus filters the feed to that glue word", async () => {
    await render({ focus: { clipId: "clip-c", patternId: "kei4-sat6" } });
    expect(current().dataset.clip).toBe("clip-c");
    expect(container.textContent).toContain("其實");
  });

  test("a multi-pattern focus activates a custom Focus pill and filters matching clips", async () => {
    await render({
      focus: {
        clipId: "clip-b",
        patternIds: ["kei4-sat6", "jyun4-loi4"],
        filterLabel: "My Focus (2)",
      },
    });
    expect(current().dataset.clip).toBe("clip-b");
    expect(container.querySelector('.wt-pills [aria-checked="true"]')?.textContent).toBe("My Focus (2)");
    await click(button("All"));
    expect(container.querySelector('.wt-pills [aria-checked="true"]')?.textContent).toBe("All");
  });

  test("WordPopover shows a toggleable HK ↔ TW Bridge card for bridged words only", async () => {
    window.localStorage.clear();
    await render();
    await click(word("l1w1"));
    const collapsed = popover()?.querySelector<HTMLButtonElement>('[data-testid="bridge-card-collapsed"] button');
    expect(collapsed?.textContent).toContain("HK ↔ TW Bridge");
    expect(collapsed?.textContent).toContain("qí shí");

    await click(collapsed!);
    const card = popover()?.querySelector<HTMLElement>('[data-testid="bridge-card"]');
    expect(card?.textContent).toContain("Same word · T4 → T2");
    expect(card?.textContent).toContain("Cantonese (HK)");
    expect(card?.textContent).toContain("Taiwan Mandarin (TW)");

    await click(word("l1w6"));
    expect(popover()?.querySelector('[data-testid="bridge-card"]')).toBeNull();
    expect(popover()?.querySelector('[data-testid="bridge-card-collapsed"]')).toBeNull();
  });

  test("Examples counts other clips and jumps to one", async () => {
    await render();
    await seek(3000);
    await click(word("l2w4"));
    await settle();
    await click([...(popover()?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])].find((tab) => tab.textContent === "Examples") as HTMLElement);
    expect(popover()?.textContent).toContain("Also in 4 clips");
    await click(popover()?.querySelector(".wt-example") as HTMLElement);
    expect(props.onOpenClip).toHaveBeenCalledWith({ clipId: "clip-c", lineId: "l2" });

    await act(async () => setFocus({ clipId: "clip-c", lineId: "l2" }));
    await settle();
    expect(popover()).toBeNull();
    expect(current().dataset.clip).toBe("clip-c");
    expect(currentVideo()).toMatchObject({ paused: false, currentTime: 2.7 });
  });

  test("saves the word with the actor's audio, marks it known and keeps a memory trick", async () => {
    await render();
    await click(word("l1w6"));
    await click(button("Save word"));
    await click(button("I know this"));
    await settle();
    const audio = { label: "sprout-watch-feed", path: "clips/egg-waffle-stand/line-l1.m4a" };
    expect(writes).toEqual([
      { method: "POST", path: "/api/sprout/words", body: expect.objectContaining({ word: "雞蛋仔", reading: "gai1 daan6 zai2", line_id: "l1", english: "egg waffle", clip_audio_ref: audio }) },
      { method: "PUT", path: "/api/sprout/known-words", body: { lane: "cantonese", word: "雞蛋仔", reading: "gai1 daan6 zai2", known: true } },
    ]);
    expect(button("Save word").getAttribute("aria-pressed")).toBe("true");
    expect(button("I know this").getAttribute("aria-pressed")).toBe("true");
    expect(props.onStateChanged).toHaveBeenCalledTimes(1);

    await click(button("Add a memory trick"));
    const input = popover()?.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, "egg boy");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button("Save trick"));
    await settle();
    expect(writes.at(-1)).toEqual({ method: "PATCH", path: "/api/sprout/words/card-1", body: { memory_trick: "egg boy" } });
  });

  test("saving a known word puts it back in study", async () => {
    await render();
    await click(word("l1w6"));
    await click(button("I know this"));
    await settle();
    expect(button("I know this").getAttribute("aria-pressed")).toBe("true");
    await click(button("Save word"));
    await settle();
    expect(button("Save word").getAttribute("aria-pressed")).toBe("true");
    expect(button("I know this").getAttribute("aria-pressed")).toBe("false");
  });

  test("a failed save says so and leaves the button off", async () => {
    await render();
    await click(word("l1w6"));
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ detail: "Not built" }, { status: 501 }));
    await click(button("Save word"));
    await settle();
    expect(container.querySelector(".wt-notice")?.textContent).toBe("Could not update this word. Try again.");
    expect(button("Save word").getAttribute("aria-pressed")).toBe("false");
  });
});

describe("rail, courses and filters", () => {
  test("the mic opens speaking practice for the active line, and only where it can be scored", async () => {
    await render();
    await seek(3000);
    await click(button("Say this line"));
    expect(props.onShadow).toHaveBeenCalledWith(expect.objectContaining({
      lane: "cantonese",
      text: clip.lines[1].text,
      syllables: expect.arrayContaining([
        { char: "原", reading: "jyun4", tone: 4, asrOk: expect.any(Boolean), startMs: 0, endMs: 200 },
      ]),
      audio: { ref: { label: "sprout-watch-feed", path: "clips/egg-waffle-stand/line-l2.m4a" }, leadMs: 150, durationMs: 1550 },
      courseRefs: clip.courseRefs,
      nodeIds: expect.arrayContaining(["pattern:jyun4-loi4"]),
    }));
    expect(currentVideo().paused).toBe(true);
    await click(button("Play clip"));
    await seek(5000);
    expect(button("Say this line")).toBeUndefined();
  });

  test("the bookmark saves the active sentence", async () => {
    await render();
    await click(button("Save sentence"));
    await settle();
    expect(writes).toEqual([{ method: "POST", path: "/api/sprout/saved-lines", body: expect.objectContaining({ clip_id: "egg-waffle-stand", line_id: "l1", text: clip.lines[0].text }) }]);
    expect(button("Save sentence").getAttribute("aria-pressed")).toBe("true");
  });

  test("the course link opens the clip's lesson", async () => {
    await render();
    await click(button("Learn more in course"));
    expect(props.onOpenCourseLesson).toHaveBeenCalledWith(feedJson.clips[0].courseRefs[0]);
  });

  test("the kids preset plays kid-safe clips only", async () => {
    await render({ prefs: { ...defaultUserPrefs, audience_preset: "kids" } });
    expect(container.querySelector('.wt-pills [aria-checked="true"]')?.textContent).toBe("Kids");
    expect(container.querySelectorAll(".wt-slide")).toHaveLength(2);
    await act(async () => setFocus({ clipId: "clip-d" }));
    expect(current().dataset.clip).toBe("egg-waffle-stand");
  });

  test("a lane without clips offers courses", async () => {
    await render({ lane: "mandarin" });
    expect(container.querySelector("h1")?.textContent).toBe("No clips in Mandarin yet");
    await click(button("Open your courses"));
    expect(props.onOpenCourses).toHaveBeenCalled();
  });
});

test("every snap point stops and the feed keeps its scroll to itself", () => {
  const rule = (name: string) => css.match(new RegExp(`\\n\\.${name} \\{([^}]*)\\}`))?.[1] ?? "";
  expect(rule("wt-feed")).toMatch(/height: 100svh;[\s\S]*scroll-snap-type: y mandatory;\s*overscroll-behavior: contain;/);
  expect(rule("wt-slide")).toContain("scroll-snap-stop: always;");
});
