import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import type { NodeMastery } from "../../../src/contracts/graph.ts";
import type { RecentBite } from "../../../src/contracts/table.ts";
import type { UserPrefs } from "../../../src/contracts/words.ts";
import bitesJson from "../../../tests/fixtures/bites.json";
import feedJson from "../../../tests/fixtures/feed.json";
import graphJson from "../../../tests/fixtures/graph.json";
import type { FridgeLibraryItem } from "../api";
import { clearFridgeDataCache } from "../fridgeData";
import { coreNode } from "../graph/core";
import { clearPublished } from "../graph/feed";
import { learnerStorage } from "../learnerStorage";
import type { ShadowRequest } from "../shell";
import { soloDay } from "../table/solo";
import { syllablesOf } from "../words/syllables";
import { JourneyView } from "./JourneyView";
import { journeyOf, phrasesOf, stops } from "./stops";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const lanes = ["cantonese", "mandarin"] as const;

describe("stops", () => {
  test("twelve stops, each with real graph nodes and a readable phrase for every node", () => {
    expect(stops).toHaveLength(12);
    for (const stop of stops) {
      for (const lane of lanes) {
        const phrases = phrasesOf(stop, lane);
        for (const id of stop[lane].nodes) {
          expect(coreNode(id), id).toBeTruthy();
          expect(phrases.some((phrase) => phrase.nodes.includes(id)), `${stop.id} ${id}`).toBe(true);
        }
        for (const { text, reading } of phrases) expect(syllablesOf(lane, text, reading), text).toBeTruthy();
      }
    }
  });

  test("the first open stop is active, and skipped stops do not hold the road up", () => {
    const spoken = new Set(stops[0].cantonese.nodes);
    const masteryOf = (id: string): NodeMastery => (spoken.has(id) ? 2 : 0);
    const marks = { "cantonese-say-actually": "skipped", "cantonese-give-reasons": "known" } as const;
    const states = journeyOf("cantonese", marks, masteryOf).map((entry) => entry.state);
    expect(states.slice(0, 5)).toEqual(["done", "skipped", "known", "active", "upcoming"]);
    expect(states.filter((state) => state === "active")).toHaveLength(1);
    expect(journeyOf("mandarin", marks, () => 0)[0].state).toBe("active");
    expect(journeyOf("cantonese", {}, () => 2).every((entry) => entry.state === "done")).toBe(true);
  });
});

describe("JourneyView", () => {
  const TABLE = "20000000-0000-4000-8000-000000000001";
  const now = "2026-12-24T00:00:00.000Z";
  const library = {
    library_id: "feed", label: "sprout-watch-feed", kind: "media" as const, entry: "", app: "sprout",
    member_count: 1, bytes: 1, published_at: now,
  };
  const member = (n: number, displayName: string, avatarId: string) => ({
    userId: `u${n}`, seat: n, displayName, avatarId, joinedAt: now,
  });
  const family = (members: unknown[]) => ({
    id: TABLE, name: "Sunday yum cha", tz: "UTC", createdBy: "u1", createdAt: now, day: "2026-12-24", members,
    bites: [1, 2, 3].map((slot) => ({ slot, biteId: "family-no-sneaking-bites", title: `Bite ${slot}` })),
    completions: [1, 2, 3].map((slot) => ({ slot, userId: "u2", score: 1, completedAt: now })),
  });

  let container: HTMLDivElement;
  let root: Root;
  let table: ReturnType<typeof family> | null;
  let requests: { url: string; method: string; body: unknown }[];
  let inviteStatus: number;
  let seated: boolean;
  let saveFeedback = false;
  let slowBites: Promise<Response> | null = null;
  let checked = true;
  let [mastered, lockedDay]: [string[], unknown] = [[], null];
  const onOpenClip = vi.fn();
  const onOpenCourseLesson = vi.fn();
  const onOpenGraph = vi.fn();
  const onOpenCourse = vi.fn();
  const onPrefsChange = vi.fn();
  const noLessons: string[] = [];
  const noBites: RecentBite[] = [];
  const onBitePlayed = vi.fn();
  let courseItems: FridgeLibraryItem[];
  const onShadow = vi.fn<(request: ShadowRequest) => void>();

  function Harness({ feed, lane }: { feed: boolean; lane: (typeof lanes)[number] }) {
    const [prefs, setPrefs] = useState<UserPrefs>({ ...defaultUserPrefs, onboarding_completed: checked });
    return (
      <JourneyView
        lane={lane}
        userId="u1"
        prefs={prefs}
        onPrefsChange={async (patch) => {
          onPrefsChange(patch);
          setPrefs((current) => ({ ...current, ...patch, display_opts: { ...current.display_opts, ...patch.display_opts } }));
        }}
        onOpenClip={onOpenClip}
        onOpenCourseLesson={onOpenCourseLesson}
        onShadow={onShadow}
        onStateChanged={async () => {}}
        feedLibrary={feed ? library : null}
        fridgeFailed={false}
        fridgeLive
        courseItems={courseItems}
        screening={null}
        completedLessons={noLessons}
        cards={[]}
        reviews={0}
        recentBites={noBites}
        onBitePlayed={onBitePlayed}
        onOpenCourse={onOpenCourse}
        onOpenLibrary={() => {}}
        onOpenShow={() => {}}
        onOpenWatch={() => {}}
        joinToken={null}
        onJoinHandled={() => {}}
        onOpenOnboarding={() => {}}
        onOpenGraph={onOpenGraph}
      />
    );
  }

  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  const render = async (feed = false, lane: (typeof lanes)[number] = "cantonese") => {
    await act(async () => root.render(<Harness feed={feed} lane={lane} />));
    await settle();
    await settle();
  };
  const button = (name: string, within: HTMLElement = document.body) =>
    [...within.querySelectorAll<HTMLElement>("button, [role=radio]")].find(
      (entry) => (entry.getAttribute("aria-label") ?? entry.textContent ?? "").trim().startsWith(name),
    );
  const click = async (element: HTMLElement | null | undefined) => {
    expect(element).toBeTruthy();
    await act(async () => element!.click());
    await settle();
  };
  const card = (id: string) => container.querySelector<HTMLElement>(`[aria-labelledby="jn-${id}"]`)!;

  beforeEach(() => {
    if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
    window.localStorage.clear();
    learnerStorage.setLearner("u1");
    clearFridgeDataCache();
    clearPublished();
    vi.clearAllMocks();
    table = null;
    courseItems = [];
    requests = [];
    inviteStatus = 200;
    seated = true;
    [mastered, lockedDay] = [[], null];
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith("/api/sprout/graph/progress")) return Response.json({ nodes: mastered.map((node_id) => ({ node_id, mastery: 3, updated_at: now })), due_node_ids: [] });
      if (url.endsWith("/bites/day")) return Response.json({ bites: (lockedDay ??= JSON.parse(String(init?.body)).bites) });
      if (url.endsWith("/api/sprout/tables")) {
        return Response.json({ tables: table && seated ? [{ id: TABLE, name: table.name, tz: "UTC", joinedAt: now }] : [] });
      }
      if (!seated && url.includes(`/tables/${TABLE}`)) {
        return Response.json({ detail: "You are not at this table" }, { status: 403 });
      }
      if (url.endsWith(`/tables/${TABLE}`)) return Response.json(table);
      if (saveFeedback && url.endsWith("/bites/seen")) return Response.json({});
      if (url.endsWith("/invite")) {
        return inviteStatus === 200
          ? Response.json({ token: `${TABLE}.${"A".repeat(43)}` })
          : Response.json({ detail: "That day is over" }, { status: inviteStatus });
      }
      if (url.endsWith("/ticket")) return Response.json({ base_url: "https://files.example/t/", expires_at: "2099-01-01T00:00:00Z" });
      if (url.endsWith("/feed.json")) return Response.json(feedJson);
      if (slowBites && url.endsWith("/bites.json")) return slowBites;
      if (url.endsWith("/catalog.json")) {
        return Response.json({
          version: 2,
          courses: [["m", "Everyday Mandarin", "sprout-canto-mando-one"], ["c", "Everyday Cantonese", "sprout-cantonese-one"]].map(([id, title, fridgeLabel], rank) => ({
            id, rank, title, fridgeLabel,
            lessons: [{ id: `${id}-1`, title: `${title} hello`, order: 0, week: 0, sourceModule: "Start", available: true, pdfs: [{ id: "words", title: "Word list", bytes: 1, fridgePath: "pdfs/words.pdf" }], videos: [] }],
          })),
        });
      }
      if (url.endsWith("/graph.json")) return Response.json(graphJson);
      return new Response("Not Found", { status: 404 });
    }));
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  test("a solo learner sees one quiet bar, three bites and the whole road", async () => {
    await render();
    const strip = container.querySelector('[aria-label="Family"]')!;
    expect(strip.textContent).toContain("Study with family?");
    expect(strip.querySelectorAll(".sf-avatar")).toHaveLength(0);
    expect(container.querySelectorAll(".jn-bite")).toHaveLength(3);
    expect(container.querySelectorAll(".jn-stop")).toHaveLength(12);
    expect(container.querySelectorAll(".jn-traveler")).toHaveLength(1);
    expect(container.querySelector('li[data-state="active"]')?.textContent).toContain("Aha Moments");
    expect(requests.some(({ url, method }) => url.includes("/tables") && method !== "GET")).toBe(false);
  });

  test("a shared family shows who finished and marks them with a cheer", async () => {
    table = family([member(1, "Ming", "red-panda"), member(2, "Ma", "panda")]);
    await render();
    const members = [...container.querySelectorAll(".jn-members li")];
    expect(members.map((entry) => entry.textContent)).toEqual(["You", "Ma"]);
    expect(members.map((entry) => entry.querySelector(".sf-avatar")?.getAttribute("data-mood"))).toEqual(["idle", "cheer"]);
    expect(members[1].querySelector(".jn-pips")?.getAttribute("aria-label")).toBe("3 of 3 bites done");
    await click(button("Show family details"));
    expect(container.querySelector(".jn-ticker")?.textContent).toContain("Ma finished Bite 1");
  });

  test("a family of one stays a quiet bar", async () => {
    table = family([member(1, "Ming", "red-panda")]);
    await render();
    expect(container.querySelector('[aria-label="Family"]')?.textContent).toContain("Study with family?");
    expect(container.querySelector(".jn-members")).toBeNull();
  });

  test("an old problem goes away after the next thing that works", async () => {
    table = family([member(1, "Ming", "red-panda"), member(2, "Ma", "panda")]);
    inviteStatus = 409;
    await render();
    await click(button("Invite"));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("That day is over");
    inviteStatus = 200;
    await click(button("Close"));
    await click(button("Invite"));
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.querySelector<HTMLInputElement>("[data-agent-secret]")?.value).toContain("/table/join/");
  });

  test("a seat given up on another device goes back to solo bites", async () => {
    table = family([member(1, "Ming", "red-panda"), member(2, "Ma", "panda")]);
    await render();
    expect(container.querySelectorAll(".jn-members li")).toHaveLength(2);
    seated = false;
    await act(async () => window.dispatchEvent(new Event("focus")));
    await settle();
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("You are not at this table");
    expect(container.querySelector('[aria-label="Family"]')?.textContent).toContain("Study with family?");
    expect(container.querySelectorAll(".jn-bite")).toHaveLength(3);
  });

  test("changing language closes an open solo bite", async () => {
    await render();
    await click(container.querySelector<HTMLElement>(".jn-bite button, button.jn-bite"));
    expect(container.querySelector(".jn")).toBeNull();
    await render(false, "mandarin");
    expect(container.querySelectorAll(".jn-bite")).toHaveLength(3);
    await render();
    expect(container.querySelectorAll(".jn-bite")).toHaveLength(3);
  });

  test("the greeting, the place and the course follow the language", async () => {
    courseItems = [{ ...library, library_id: "catalog", label: "sprout-catalog" }];
    const seen = () => ({
      scene: container.querySelector(".scene")?.getAttribute("data-lane"),
      place: container.querySelector(".jn-place")?.textContent,
      road: container.querySelector("#jn-road")?.textContent,
      lesson: container.querySelector(".rl-card strong")?.textContent,
      hello: container.querySelector(".cr-bubble strong")?.getAttribute("lang"),
    });
    await render();
    expect(seen()).toEqual({
      scene: "cantonese", place: "Hong Kong Cantonese", road: "Your Cantonese road", lesson: "Everyday Cantonese hello", hello: "zh-HK",
    });
    await render(false, "mandarin");
    expect(seen()).toEqual({
      scene: "mandarin", place: "Taiwan Mandarin", road: "Your Mandarin road", lesson: "Everyday Mandarin hello", hello: "zh-TW",
    });
    await click(container.querySelector<HTMLElement>(".rl-card"));
    expect(onOpenCourseLesson).toHaveBeenCalledWith({ lessonId: "m-1" });
    await click(button("Course map"));
    expect(onOpenCourse).toHaveBeenCalledWith("m");
  });

  test("Detailed is remembered, and Simple is the default", async () => {
    await render();
    expect(container.querySelector(".jn-road")).toBeTruthy();
    await click(button("Detailed"));
    expect(container.querySelectorAll(".jn-card")).toHaveLength(12);
    act(() => root.unmount());
    root = createRoot(container);
    await render();
    expect(container.querySelectorAll(".jn-card")).toHaveLength(12);
  });

  test("a stop leads to its clip, its graph node and speaking practice", async () => {
    await render(true);
    await click(button("Detailed"));
    await click(button("Watch clip", card("aha-moments")));
    expect(onOpenClip).toHaveBeenCalledWith(expect.objectContaining({ clipId: "egg-waffle-stand", patternId: "jyun4-loi4" }));
    await click(button("Graph", card("aha-moments")));
    expect(onOpenGraph).toHaveBeenCalledWith("pattern:jyun4-loi4");
    await click(button("Say it", card("aha-moments")));
    expect(onShadow.mock.calls[0][0]).toMatchObject({ lane: "cantonese", nodeIds: ["pattern:jyun4-loi4"] });
  });

  test("a course button appears only for a published lesson", async () => {
    await render(true);
    await click(button("Detailed"));
    expect(button("Course lesson", card("aha-moments"))).toBeUndefined();
    await click(button("Course lesson", card("say-actually")));
    expect(onOpenCourseLesson).toHaveBeenCalledWith(expect.objectContaining({ lessonId: "lesson-example" }));
  });

  test("without a library there is no clip or course to offer", async () => {
    await render();
    await click(button("Detailed"));
    expect(button("Watch clip")).toBeUndefined();
    expect(button("Course lesson")).toBeUndefined();
  });

  test("skipping moves the road on, and it can be undone", async () => {
    await render();
    await click(container.querySelector<HTMLElement>(".jn-stop"));
    await click(button("Skip"));
    expect(onPrefsChange).toHaveBeenLastCalledWith({ journey_marks: { "cantonese-aha-moments": "skipped" } });
    expect(container.querySelector('li[data-state="active"]')?.textContent).toContain("Say “Actually”");
    await click(container.querySelector<HTMLElement>(".jn-stop"));
    await click(button("Bring it back"));
    expect(onPrefsChange).toHaveBeenLastCalledWith({ journey_marks: {} });
    expect(container.querySelector('li[data-state="active"]')?.textContent).toContain("Aha Moments");
  });

  test("I know this credits the graph", async () => {
    await render();
    await click(container.querySelector<HTMLElement>(".jn-stop"));
    await click(button("I know this"));
    expect(onPrefsChange).toHaveBeenLastCalledWith({ journey_marks: { "cantonese-aha-moments": "known" } });
    expect(requests.some(({ method, body }) => method === "POST" && JSON.stringify(body).includes("pattern:jyun4-loi4"))).toBe(true);
  });

  test("playing a bite records it, and one tap says how it was", async () => {
    await render();
    await click(container.querySelector<HTMLElement>("button.jn-bite"));
    const seen = () => requests.filter(({ url }) => url.endsWith("/bites/seen")).map(({ body }) => body as Record<string, string>);
    expect(seen()).toEqual([{ bite_id: expect.stringMatching(/^family-/), lane: "cantonese", day: soloDay() }]);
    expect(onBitePlayed).toHaveBeenCalledWith({ id: seen()[0].bite_id, day: soloDay() });
    for (let step = 0; step < 12 && !button("Too hard"); step += 1) {
      const option = container.querySelector<HTMLElement>(".tb-option:not([disabled])");
      if (option) await click(option);
      await click(button("Continue") ?? button("Finish bite"));
    }
    await click(button("Too hard"));
    expect(container.textContent).toContain("That did not save");
    saveFeedback = true;
    await click(button("Too hard"));
    expect(seen().at(-1)).toEqual({ ...seen()[0], feedback: "too_hard" });
    expect(container.textContent).toContain("Thanks, noted.");
  });

  test("a starter phrase plays its own recording, with no library and no device voice", async () => {
    const played: string[] = [];
    const speak = vi.fn();
    vi.stubGlobal("speechSynthesis", { speak, cancel: vi.fn(), getVoices: () => [] });
    vi.stubGlobal("Audio", class { src = ""; pause() {} async play() { played.push(this.src); } });
    await render();
    await click(container.querySelector<HTMLElement>("button.jn-bite"));
    expect(container.querySelector(".tb-silent")).toBeNull();
    await click(container.querySelector<HTMLElement>('.tb-step [aria-label^="Play "]'));
    expect(played).toEqual([expect.stringMatching(/^\/starter-audio\/cantonese\/[a-z-]+-p1\.mp3$/)]);
    expect(speak).not.toHaveBeenCalled();
    expect(requests.filter(({ url }) => url.endsWith("/ticket"))).toEqual([]);
    expect(container.querySelector(".tb-problem")).toBeNull();
  });

  test("a solo learner's finished bites come back after a reload", async () => {
    await render();
    const saved = JSON.parse(window.localStorage.getItem("sprout:u1:bites:cantonese")!);
    expect(saved.day).toBe(soloDay());
    window.localStorage.setItem("sprout:u1:bites:cantonese", JSON.stringify({ ...saved, done: { 1: 1, 2: 1, 3: null } }));
    act(() => root.unmount());
    root = createRoot(container);
    await render();
    expect(container.querySelectorAll('.jn-bite[data-done="true"]')).toHaveLength(3);
    expect(container.querySelector(".jn-today")?.textContent).toContain("Done for today");
    expect(container.querySelector(".jn-traveler .sf-avatar")?.getAttribute("data-mood")).toBe("cheer");
  });

  test("a slow Fridge locks the day with its own bites, not the starters shown first", async () => {
    let arrive = (_response: Response) => {};
    slowBites = new Promise((resolve) => { arrive = resolve; });
    await render(true);
    await vi.waitFor(async () => {
      await settle();
      expect(container.querySelector(".jn-bites")?.textContent).not.toContain("Loading");
    }, 3_000);
    const locks = () => requests.filter(({ url }) => url.endsWith("/bites/day")).map(({ body }) => (body as { bites: { biteId: string }[] }).bites[0].biteId);
    expect(locks()).toEqual([]);
    await act(async () => arrive(Response.json(bitesJson)));
    slowBites = null;
    await settle();
    expect(locks()).toEqual(["the-last-egg-waffle"]);
  });

  test("the first bites are not made final until the starting check is done or skipped", async () => {
    const locks = () => requests.filter(({ url }) => url.endsWith("/bites/day"));
    checked = false;
    await render(true);
    checked = true;
    expect(container.querySelectorAll(".jn-bite")).toHaveLength(3);
    expect(locks()).toEqual([]);
    act(() => root.unmount());
    root = createRoot(container);
    await render(true);
    expect(locks()).toHaveLength(1);
  });

  test("a second device shows the same solo bites after the learner's mastery changes", async () => {
    const bites = () => JSON.parse(window.localStorage.getItem("sprout:u1:bites:cantonese")!).bites;
    const openOnNewDevice = async () => {
      act(() => root.unmount());
      window.localStorage.clear();
      root = createRoot(container);
      await render(true);
      return bites();
    };
    const first = await openOnNewDevice();
    mastered = stops.slice(0, 6).flatMap((stop) => stop.cantonese.nodes);
    expect(await openOnNewDevice()).toEqual(first);
    lockedDay = null;
    expect(await openOnNewDevice()).not.toEqual(first);
  });
});
