import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import type { NodeMastery } from "../../../src/contracts/graph.ts";
import type { FeedManifest } from "../../../src/contracts/watch.ts";
import feedJson from "../../../tests/fixtures/feed.json";
import graphJson from "../../../tests/fixtures/graph.json";
import type { EarCard, FridgeLibraryItem } from "../api";
import { courseModels } from "../courseProgress";
import { clearFridgeDataCache } from "../fridgeData";
import { coreGraph } from "../graph/core";
import { graphFromFeed } from "../graph/feed";
import { mergeGraphs, type Graph } from "../graph/model";
import { clearScreening } from "../screening";
import { NextStop } from "./NextStop";
import { ProgressPanel } from "./ProgressPanel";
import { ClipRail, CourseRail, ShowRail } from "./Rails";
import { Road } from "./Road";
import { StopDetails } from "./StopDetails";
import { clipsForNodes, coursesForNodes, formatTimestamp, stopLinksFor } from "./stopLinks";
import { journeyOf, phrasesOf, stops } from "./stops";
import { lessonsDoneIn, type Courses } from "./useCourses";
import { countLearnedWords } from "./useProgress";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const feed = feedJson as unknown as FeedManifest;
const mergedGraph: Graph = mergeGraphs(coreGraph, graphFromFeed(feed), graphJson as unknown as Graph);

const sampleCatalog = {
  version: 2 as const,
  courses: [
    {
      id: "ck",
      rank: 0,
      title: "Cantonese Starter",
      fridgeLabel: "sprout-cantonese-starter",
      lessons: [
        {
          id: "ck-1",
          title: "First greetings",
          order: 0,
          week: 0,
          sourceModule: "Unit 1: Hello",
          available: true,
          pdfs: [],
          videos: [{ id: "v1", mediaId: "m1", title: "First greetings", seconds: 180, bytes: 1, fridgePath: "v/1.mp4", thumbPath: "t/1.jpg" }],
        },
        {
          id: "ck-2",
          title: "Ordering tea",
          order: 1,
          week: 0,
          sourceModule: "Unit 1: Hello",
          available: true,
          pdfs: [],
          videos: [{ id: "v2", mediaId: "m2", title: "Ordering tea", seconds: 240, bytes: 1, fridgePath: "v/2.mp4", thumbPath: "t/2.jpg" }],
        },
        {
          id: "ck-3",
          title: "At the market",
          order: 2,
          week: 1,
          sourceModule: "Unit 2: Out",
          available: true,
          pdfs: [],
          videos: [{ id: "v3", mediaId: "m3", title: "At the market", seconds: 300, bytes: 1, fridgePath: "v/3.mp4", thumbPath: "t/3.jpg" }],
        },
      ],
    },
    {
      id: "mb",
      rank: 1,
      title: "Mandarin Starter",
      fridgeLabel: "sprout-canto-mando-starter",
      lessons: [
        {
          id: "mb-1",
          title: "Tone basics",
          order: 0,
          week: 0,
          sourceModule: "Unit 1: Tones",
          available: true,
          pdfs: [],
          videos: [{ id: "v4", mediaId: "m4", title: "Tone basics", seconds: 120, bytes: 1, fridgePath: "v/4.mp4", thumbPath: "t/4.jpg" }],
        },
      ],
    },
  ],
};

describe("stops and progress helpers", () => {
  test("marks done, known, skipped and active stops", () => {
    const mastery = new Map<string, NodeMastery>([
      [stops[0].cantonese.nodes[0], 2],
      [stops[3].cantonese.nodes[0], 2],
    ]);
    const journey = journeyOf(
      "cantonese",
      { "cantonese-say-actually": "known", "cantonese-give-reasons": "skipped" },
      (id) => mastery.get(id) ?? 0,
    );
    expect(journey.slice(0, 5).map(({ state }) => state)).toEqual(["done", "known", "skipped", "active", "upcoming"]);
    expect(journey[3]).toMatchObject({ spoken: 1, total: 2 });
  });

  test("connects stops strictly to real course lessons and clips without inventing links", () => {
    expect(formatTimestamp(90)).toBe("1:30");
    expect(formatTimestamp(5)).toBe("0:05");

    const stop1Links = stopLinksFor(stops[0], "cantonese", { graph: mergedGraph, feed });
    expect(stop1Links.courses).toEqual([]);
    expect(stop1Links.clips).toHaveLength(1);
    expect(stop1Links.clips[0]).toMatchObject({
      title: "The last egg waffle",
      showTitle: "Sample Street",
      focus: { clipId: "egg-waffle-stand", lineId: "l2", patternId: "jyun4-loi4" },
    });

    const stop2Links = stopLinksFor(stops[1], "cantonese", { graph: mergedGraph, feed });
    expect(stop2Links.courses).toHaveLength(1);
    expect(stop2Links.courses[0]).toMatchObject({
      title: "Example lesson",
      ref: { lessonId: "lesson-example", timestampSec: 90 },
    });
    expect(stop2Links.clips).toHaveLength(1);

    const mandoLinks = stopLinksFor(stops[0], "mandarin", { graph: mergedGraph, feed });
    expect(mandoLinks.courses).toEqual([]);
    expect(mandoLinks.clips).toEqual([]);

    const adultFeed: FeedManifest = {
      ...feed,
      clips: feed.clips.map((clip) => ({ ...clip, kidSafe: false })),
    };
    expect(clipsForNodes(stops[0].cantonese.nodes, { lane: "cantonese", feed: adultFeed, kidsOnly: true })).toEqual([]);
    expect(coursesForNodes(coreGraph, stops[1].cantonese.nodes)).toEqual([]);
  });

  test("counts learned words per language without double counting", () => {
    const known = [
      { lane: "cantonese" as const, word: "其實", reading: "kei4 sat6", source: "tap" as const, known_at: "2026-12-24T00:00:00Z" },
      { lane: "cantonese" as const, word: "埋單", reading: "maai4 daan1", source: "review" as const, known_at: "2026-12-24T00:00:00Z" },
      { lane: "mandarin" as const, word: "結帳", reading: "jié zhàng", source: "tap" as const, known_at: "2026-12-24T00:00:00Z" },
    ];
    const cards: EarCard[] = [
      {
        id: "c1", source_kind: "watch", source_id: "cantonese:埋單:maai4 daan1", pack_id: "",
        canto_trad: "埋單", canto_jyutping: "maai4 daan1", mando_trad: "", mando_pinyin: "",
        english: "bill", bridge_note: "", stability: 5, difficulty: 4, reps: 3, lapses: 0,
        due_at: 0, last_reviewed_at: null, created_at: "2026-12-24T00:00:00Z",
      },
      {
        id: "c2", source_kind: "pack", source_id: "p1", pack_id: "pack-1",
        canto_trad: "唔該", canto_jyutping: "m4 goi1", mando_trad: "謝謝", mando_pinyin: "xiè xie",
        english: "thanks", bridge_note: "", stability: 4, difficulty: 4, reps: 2, lapses: 0,
        due_at: 0, last_reviewed_at: null, created_at: "2026-12-24T00:00:00Z",
      },
    ];
    expect(countLearnedWords("cantonese", known, cards)).toBe(3);
    expect(countLearnedWords("mandarin", known, cards)).toBe(2);
  });

  test("counts finished lessons per language", () => {
    const models = courseModels(sampleCatalog, new Set(["ck-1", "mb-1"]), new Map());
    expect(lessonsDoneIn(models, "cantonese")).toBe(1);
    expect(lessonsDoneIn(models, "mandarin")).toBe(1);
  });
});

describe("Road, ProgressPanel, StopDetails and Rails UI", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.clear();
    clearFridgeDataCache();
    clearScreening();
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/ticket")) {
          return Response.json({ base_url: "https://files.example/t/", expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url.endsWith("/warm")) return Response.json({ items: [] });
        return new Response("Not Found", { status: 404 });
      }),
    );
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  const render = async (ui: ReactNode) => {
    await act(async () => root.render(ui));
  };

  test("ProgressPanel stays hidden until there is progress, then shows only what was earned", async () => {
    await render(<ProgressPanel lane="cantonese" lessons={0} words={null} reviews={0} />);
    expect(container.textContent).toBe("");
    await render(<ProgressPanel lane="mandarin" lessons={12} words={1} reviews={0} />);
    expect([...container.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      "12 lessons finished",
      "1 Mandarin word learned",
    ]);
  });

  test("NextStop shows the phrase to earn and opens the stop, its lesson and its clip", async () => {
    const [onOpen, onWatch, onCourse] = [vi.fn(), vi.fn(), vi.fn()];
    const progress = journeyOf("cantonese", {}, () => 0)[1];
    const [phrase] = phrasesOf(progress.stop, "cantonese");
    await render(
      <NextStop
        lane="cantonese"
        progress={progress}
        total={12}
        links={stopLinksFor(progress.stop, "cantonese", { graph: mergedGraph, feed })}
        onOpen={onOpen}
        onWatch={onWatch}
        onCourse={onCourse}
      />,
    );
    expect(container.textContent).toContain("Stop 2 of 12");
    expect(container.textContent).toContain(phrase.text);
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual(["Open this stop", "Example lesson", "The last egg waffle"]);
    for (const button of buttons) await act(async () => button.click());
    expect(onOpen).toHaveBeenCalledOnce();
    expect(onCourse).toHaveBeenCalledWith(expect.objectContaining({ lessonId: "lesson-example" }));
    expect(onWatch).toHaveBeenCalledWith(expect.objectContaining({ clipId: "egg-waffle-stand" }));
  });

  test("Road draws every stop and puts the companion on the current one", async () => {
    const onOpen = vi.fn();
    const mastery = new Map<string, NodeMastery>(
      stops.slice(0, 5).flatMap((stop) => stop.mandarin.nodes.map((id) => [id, 2 as const])),
    );
    const halfway = journeyOf("mandarin", { "mandarin-instant-reactions": "skipped" }, (id) => mastery.get(id) ?? 0);
    await render(<Road lane="mandarin" journey={halfway} companion="panda" cheering={false} onOpen={onOpen} />);
    expect(container.querySelectorAll(".jn-stop")).toHaveLength(12);
    expect(container.querySelectorAll('li[data-state="done"]')).toHaveLength(5);
    expect(container.querySelectorAll('.jn-path [data-done="true"]')).toHaveLength(6);
    expect(container.querySelector('li[data-state="skipped"]')?.textContent).toContain("Skipped");
    expect(container.querySelector('li[data-state="active"] .jn-traveler')).toBeTruthy();
    await act(async () => container.querySelector<HTMLButtonElement>('li[data-state="active"] .jn-stop')?.click());
    expect(onOpen).toHaveBeenCalledWith(stops[6].id);
  });

  test("StopDetails opens matching course lessons and clips and shows timestamps", async () => {
    const onWatch = vi.fn();
    const onCourse = vi.fn();
    const journey = journeyOf("cantonese", {}, () => 0);
    const stop2 = journey[1];
    const links = stopLinksFor(stop2.stop, "cantonese", { graph: mergedGraph, feed });
    await render(
      <StopDetails
        progress={stop2}
        lane="cantonese"
        prefs={defaultUserPrefs}
        masteryOf={() => 0}
        linksFor={() => links}
        onWatch={onWatch}
        onSay={vi.fn()}
        onGraph={vi.fn()}
        onCourse={onCourse}
        onMark={vi.fn()}
      />,
    );
    expect(container.textContent).toContain("Example lesson");
    expect(container.textContent).toContain("Starts at 1:30");
    expect(container.textContent).toContain("The last egg waffle");
    expect(container.textContent).toContain("Sample Street");

    const courseBtn = container.querySelector<HTMLButtonElement>('[aria-label^="Course lesson"]');
    const clipBtn = container.querySelector<HTMLButtonElement>('[aria-label^="Watch clip"]');
    await act(async () => courseBtn?.click());
    await act(async () => clipBtn?.click());
    expect(onCourse).toHaveBeenCalledWith(expect.objectContaining({ lessonId: "lesson-example", timestampSec: 90 }));
    expect(onWatch).toHaveBeenCalledWith(expect.objectContaining({ clipId: "egg-waffle-stand", lineId: "l1" }));
  });

  test("CourseRail shows resume position, finished course state, skeleton, arrow buttons and keyboard navigation", async () => {
    const onOpenLesson = vi.fn();
    const onOpenCourse = vi.fn();
    const loadingCourses: Courses = {
      libraryId: "catalog",
      loading: true,
      models: [],
      touched: new Map(),
      completedIds: new Set(),
    };
    await render(
      <CourseRail
        lane="cantonese"
        userId="u1"
        courses={loadingCourses}
        onOpenLesson={onOpenLesson}
        onOpenCourse={onOpenCourse}
      />,
    );
    expect(container.querySelector(".jr-rail-skel")).toBeTruthy();
    expect(container.querySelector('.jr-rail-skel li[data-first="true"]')).toBeTruthy();

    const touched = new Map([["ck-2", "2026-12-24T12:00:00Z"]]);
    const doneIds = new Set(["ck-1"]);
    const halfCourses: Courses = {
      libraryId: "catalog",
      loading: false,
      models: courseModels(sampleCatalog, doneIds, touched),
      touched,
      completedIds: doneIds,
    };
    await render(
      <CourseRail
        lane="cantonese"
        userId="u1"
        courses={halfCourses}
        onOpenLesson={onOpenLesson}
        onOpenCourse={onOpenCourse}
      />,
    );
    expect(container.querySelector(".rl-tag")?.textContent).toBe("Resume");
    expect(container.textContent).toContain("1 of 2 done");

    const track = container.querySelector<HTMLUListElement>(".jr-rail-track")!;
    const scrollBy = vi.fn();
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 1200 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 500 });
    Object.defineProperty(track, "scrollLeft", { configurable: true, writable: true, value: 0 });
    track.scrollBy = scrollBy;
    await act(async () => track.dispatchEvent(new Event("scroll")));

    const nextArrow = container.querySelector<HTMLButtonElement>('.jr-rail-arrow[data-dir="next"]')!;
    const prevArrow = container.querySelector<HTMLButtonElement>('.jr-rail-arrow[data-dir="prev"]')!;
    expect(prevArrow.disabled).toBe(true);
    expect(nextArrow.disabled).toBe(false);
    await act(async () => nextArrow.click());
    expect(scrollBy).toHaveBeenCalledWith(expect.objectContaining({ left: 400 }));

    const cards = [...container.querySelectorAll<HTMLButtonElement>(".rl-card")];
    cards[0].focus();
    expect(document.activeElement).toBe(cards[0]);
    await act(async () => {
      track.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(cards[1]);
    await act(async () => {
      track.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(document.activeElement).toBe(cards[0]);

    const allDoneIds = new Set(["ck-1", "ck-2", "ck-3"]);
    const doneCourses: Courses = {
      libraryId: "catalog",
      loading: false,
      models: courseModels(sampleCatalog, allDoneIds, touched),
      touched,
      completedIds: allDoneIds,
    };
    await render(
      <CourseRail
        lane="cantonese"
        userId="u1"
        courses={doneCourses}
        onOpenLesson={onOpenLesson}
        onOpenCourse={onOpenCourse}
      />,
    );
    expect(container.querySelector("#rl-course")?.textContent).toContain("Finished: Cantonese Starter");
    expect(container.querySelectorAll(".rl-card")).toHaveLength(3);
    expect(container.querySelector(".rl-tag")?.textContent).toBe("Done");
  });

  test("ShowRail renders a tall skeleton while loading and ClipRail supports keyboard navigation", async () => {
    let resolveFetch: (value: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/ticket")) {
          return Response.json({ base_url: "https://files.example/t/", expires_at: "2099-01-01T00:00:00Z" });
        }
        return await new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      }),
    );
    const lib: FridgeLibraryItem = {
      library_id: "shows",
      label: "sprout-movies-tv",
      kind: "media",
      entry: "",
      app: "sprout",
      member_count: 2,
      bytes: 1,
      published_at: "2026-12-24T00:00:00Z",
    };
    await render(<ShowRail library={lib} onOpenShow={vi.fn()} onOpenShows={vi.fn()} />);
    expect(container.querySelector('.jr-rail-skel li[data-shape="tall"]')).toBeTruthy();

    await act(async () => {
      resolveFetch(
        Response.json([
          { id: "sample_show_10000", title: "Harbour Tea", group: "Harbour Days", kind: "TV", file: "ep1.mp4" },
        ]),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(container.querySelector(".jr-rail-skel")).toBeNull();
    expect(container.querySelector("#rl-shows")?.textContent).toBe("Shows and movies");

    const openDrive = vi.fn();
    await render(<ShowRail library={{ ...lib, library_id: "drive-only" }} onOpenShow={openDrive} onOpenShows={vi.fn()} />);
    await act(async () => {
      resolveFetch(Response.json([
        { id: "sample_show_20000", title: "First visit", group: "Tea House", kind: "TV" },
        { id: "sample_show_20001", title: "Next visit", group: "Tea House", kind: "TV" },
      ]));
    });
    expect(container.querySelectorAll(".rl-card")).toHaveLength(1);
    expect(container.querySelector(".rl-tag")?.textContent).toBe("In Drive");
    expect(container.textContent).toContain("See all 2");
    await act(async () => container.querySelector<HTMLButtonElement>(".rl-card")!.click());
    expect(openDrive).toHaveBeenCalledWith("sample_show_20000");

    const onOpenClip = vi.fn();
    await render(
      <ClipRail
        lane="cantonese"
        libraryId="feed"
        feed={feed}
        kidsOnly={false}
        onOpenClip={onOpenClip}
        onOpenWatch={vi.fn()}
      />,
    );
    expect(container.querySelector("#rl-clips")?.textContent).toBe("Short clips in Cantonese");
    await act(async () => container.querySelector<HTMLButtonElement>(".rl-card")?.click());
    expect(onOpenClip).toHaveBeenCalledWith({ clipId: "egg-waffle-stand" });
  });
});
