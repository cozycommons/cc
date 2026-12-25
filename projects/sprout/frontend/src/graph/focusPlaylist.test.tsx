import { readFileSync } from "node:fs";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import { FeedManifest } from "../../../src/contracts/watch.ts";
import { clearFridgeDataCache } from "../fridgeData";
import { feedCards, filterOptions, multiPatternFilter, parseMultiPatternFilter } from "../watch/feed";
import { coreGraph } from "./core";
import { clearPublished, graphFromFeed } from "./feed";
import { buildFocusPlaylist, buildQuickFocusPlaylist, laneFocusIds, QUICK_FOCUS_SECONDS } from "./focusPlaylist";
import { GraphView } from "./GraphView";
import { mergeGraphs, viewGraph } from "./model";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = (name: string) => JSON.parse(readFileSync(`tests/fixtures/${name}.json`, "utf8"));
const baseFeed = FeedManifest.parse(fixture("feed"));
const [sampleClip] = baseFeed.clips;
const multiClipFeed: FeedManifest = {
  ...baseFeed,
  clips: [
    sampleClip,
    {
      ...sampleClip,
      clipId: "late-night-noodles",
      title: "Late night noodles",
      band: 3,
      kidSafe: false,
      patternTags: ["gan1-zyu6", "jyun4-loi4"],
      interestScore: 90,
    },
    {
      ...sampleClip,
      clipId: "rainy-day",
      title: "Rainy day",
      band: 1,
      kidSafe: true,
      patternTags: ["so2-ji5"],
      interestScore: 60,
    },
  ],
};

describe("focusPlaylist model", () => {
  const fullGraph = mergeGraphs(coreGraph, graphFromFeed(multiClipFeed));
  const cantoView = viewGraph(fullGraph, "cantonese");

  test("builds an ordered queue of matching Watch clips and Say-it prompts with multi-pattern watchFocus", () => {
    const playlist = buildFocusPlaylist({
      view: cantoView,
      feed: multiClipFeed,
      nodeIds: ["pattern:kei4-sat6", "pattern:gan1-zyu6", "pattern:qi2-shi2"],
      source: "focus",
    });

    expect(playlist.nodeIds).toEqual(["pattern:kei4-sat6", "pattern:gan1-zyu6"]);
    expect(playlist.patternIds).toEqual(["kei4-sat6", "gan1-zyu6"]);
    expect(playlist.clipSteps.map((step) => step.clipId)).toEqual(["egg-waffle-stand", "late-night-noodles"]);
    expect(playlist.saySteps.map((step) => step.label)).toEqual(["其實", "跟住"]);
    expect(playlist.steps.map((step) => `${step.kind}:${step.nodeId}`)).toEqual([
      "clip:pattern:kei4-sat6",
      "say:pattern:kei4-sat6",
      "clip:pattern:gan1-zyu6",
      "say:pattern:gan1-zyu6",
    ]);
    expect(playlist.watchFocus).toEqual({
      clipId: "egg-waffle-stand",
      lineId: "l1",
      patternId: "kei4-sat6",
      patternIds: ["kei4-sat6", "gan1-zyu6"],
      filterLabel: "My Focus (2)",
    });
  });

  test("respects kidsOnly, deduplicates clips, and supports tone pairs and two-part patterns", () => {
    const playlist = buildFocusPlaylist({
      view: cantoView,
      feed: multiClipFeed,
      nodeIds: ["pattern:kei4-sat6", "pattern:jyun4-loi4", "pattern:gan1-zyu6", "pattern:jat1-zau6", "tone_pair:buy-or-sell-tones"],
      source: "focus",
      kidsOnly: true,
    });

    expect(playlist.clipSteps.map((step) => step.clipId)).toEqual(["egg-waffle-stand"]);
    expect(playlist.saySteps.map((step) => step.label)).toEqual([
      "其實",
      "原來",
      "跟住",
      "我一返到屋企就瞓覺。",
      "買",
    ]);
  });

  test("buildQuickFocusPlaylist caps recommended queue within the 3-minute budget", () => {
    const ids = [
      "pattern:kei4-sat6",
      "pattern:jyun4-loi4",
      "pattern:gan1-zyu6",
      "pattern:so2-ji5",
      "pattern:syun3-laa1",
      "pattern:daan6-hai6",
      "pattern:hou2-ci5",
      "pattern:seoi1-jin4",
    ];
    const quick = buildQuickFocusPlaylist({ view: cantoView, feed: multiClipFeed, nodeIds: ids });
    expect(quick.source).toBe("recommended");
    expect(quick.estSeconds).toBeLessThanOrEqual(QUICK_FOCUS_SECONDS);
    expect(quick.steps.length).toBeGreaterThanOrEqual(4);
    expect(quick.watchFocus?.filterLabel).toBe("3-min Focus");
  });

  test("laneFocusIds canonicalizes twins and filters out other-lane nodes", () => {
    expect(
      laneFocusIds(cantoView, [
        "word:cantonese:其實:kei4 sat6",
        "pattern:kei4-sat6",
        "pattern:qi2-shi2",
        "pattern:gan1-zyu6",
      ]),
    ).toEqual(["pattern:kei4-sat6", "pattern:gan1-zyu6"]);
  });
});

describe("Watch multi-pattern filter", () => {
  const scope = { feed: multiClipFeed, lane: "cantonese" as const, kidsOnly: false };

  test("round-trips multi-pattern filter values and sorts clips by matched focus patterns", () => {
    const filter = multiPatternFilter(["kei4-sat6", "gan1-zyu6", "kei4-sat6"]);
    expect(filter).toBe("patterns:kei4-sat6,gan1-zyu6");
    expect(parseMultiPatternFilter(filter)).toEqual(["kei4-sat6", "gan1-zyu6"]);
    expect(parseMultiPatternFilter("all")).toBeNull();

    const options = filterOptions({
      ...scope,
      customFilter: { patternIds: ["kei4-sat6", "gan1-zyu6"], label: "My Focus (2)" },
    });
    expect(options[1]).toEqual({ value: "patterns:kei4-sat6,gan1-zyu6", label: "My Focus (2)" });

    const cards = feedCards({ ...scope, filter, earBand: null });
    expect(cards.map((card) => card.clipId)).toEqual(["egg-waffle-stand", "late-night-noodles"]);

    const dualMatch = feedCards({
      ...scope,
      filter: multiPatternFilter(["gan1-zyu6", "jyun4-loi4"]),
      earBand: null,
    });
    expect(dualMatch.map((card) => card.clipId)).toEqual(["late-night-noodles", "egg-waffle-stand"]);

    const kidsCards = feedCards({ ...scope, kidsOnly: true, filter, earBand: null });
    expect(kidsCards.map((card) => card.clipId)).toEqual(["egg-waffle-stand"]);
  });
});

describe("GraphView Focus Playlist bar", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onOpenClip = vi.fn();
  const onShadow = vi.fn();
  const library = {
    library_id: "feed", label: "sprout-watch-feed", kind: "media" as const, entry: "", app: "sprout",
    member_count: 1, bytes: 1, published_at: "2026-12-23T00:00:00Z",
  };

  function Harness({ initialFocus }: { initialFocus: string[] }) {
    const [prefs, setPrefs] = useState({ ...defaultUserPrefs, focus_node_ids: initialFocus });
    return (
      <GraphView
        lane="cantonese"
        userId="u"
        prefs={prefs}
        onPrefsChange={async (patch) => {
          setPrefs((current) => ({ ...current, ...patch, display_opts: { ...current.display_opts, ...patch.display_opts } }));
        }}
        onOpenClip={onOpenClip}
        onOpenCourseLesson={vi.fn()}
        onShadow={onShadow}
        onStateChanged={async () => {}}
        feedLibrary={library}
      />
    );
  }

  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const click = async (element: Element | null | undefined) => {
    expect(element).toBeTruthy();
    await act(async () => { element!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await settle();
  };
  const button = (text: string) =>
    [...container.querySelectorAll("button")].find((entry) => entry.textContent?.includes(text));

  beforeEach(() => {
    if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
    clearFridgeDataCache();
    clearPublished();
    vi.clearAllMocks();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/sprout/graph/progress")) return Response.json({ nodes: [], due_node_ids: [] });
      if (url.endsWith("/ticket")) return Response.json({ base_url: "https://files.example/t/", expires_at: "2099-01-01T00:00:00Z" });
      if (url.endsWith("/feed.json")) return Response.json(multiClipFeed);
      if (url.endsWith("/graph.json")) return Response.json(fixture("graph"));
      return new Response("Not Found", { status: 404 });
    }));
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  test("shows Start 3-min focus with no starred nodes and Play my focus (N) when starred", async () => {
    await act(async () => root.render(<Harness initialFocus={[]} />));
    await settle();

    expect(button("Play my focus")).toBeUndefined();
    expect(button("Start 3-min focus")).toBeTruthy();
    await click(button("Start 3-min focus"));
    expect(container.querySelector('[data-testid="focus-playlist-queue"]')?.textContent).toContain("3-min Focus queue");

    await act(async () => root.render(<Harness key="starred" initialFocus={["pattern:kei4-sat6", "pattern:gan1-zyu6"]} />));
    await settle();

    expect(button("Play my focus (2)")).toBeTruthy();
    await click(button("Play my focus (2)"));
    const queue = container.querySelector('[data-testid="focus-playlist-queue"]')!;
    expect(queue.textContent).toContain("My Focus queue (2)");

    await click(button("Watch focus clips (2)"));
    expect(onOpenClip).toHaveBeenCalledWith({
      clipId: "egg-waffle-stand",
      lineId: "l1",
      patternId: "kei4-sat6",
      patternIds: ["kei4-sat6", "gan1-zyu6"],
      filterLabel: "My Focus (2)",
    });

    await click(button("Next: Say 其實"));
    expect(onShadow).toHaveBeenCalledWith(expect.objectContaining({ text: "其實", nodeIds: ["pattern:kei4-sat6"] }));
    const request = onShadow.mock.lastCall![0];
    await act(async () => request.onProgress());
    expect(queue.textContent).toContain("3/4 done");
    expect(button("Next: Say 跟住")).toBeTruthy();
  });
});
