import { readFileSync } from "node:fs";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import { clearFridgeDataCache } from "../fridgeData";
import { clearPublished } from "./feed";
import { GraphView } from "./GraphView";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = (name: string) => JSON.parse(readFileSync(`tests/fixtures/${name}.json`, "utf8"));
const library = {
  library_id: "feed", label: "sprout-watch-feed", kind: "media" as const, entry: "", app: "sprout",
  member_count: 1, bytes: 1, published_at: "2026-12-23T00:00:00Z",
};

describe("GraphView", () => {
  let container: HTMLDivElement;
  let root: Root;
  let requests: { url: string; method: string; body: unknown }[];
  const onOpenClip = vi.fn();
  const onOpenCourseLesson = vi.fn();
  const onPrefsChange = vi.fn();
  const onShadow = vi.fn();

  function Harness({ feed }: { feed: boolean }) {
    const [prefs, setPrefs] = useState(defaultUserPrefs);
    return (
      <GraphView
        lane="cantonese"
        userId="u"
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
      />
    );
  }

  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const render = async (feed = true) => {
    await act(async () => root.render(<Harness feed={feed} />));
    await settle();
  };
  const click = async (element: Element | null | undefined) => {
    expect(element).toBeTruthy();
    await act(async () => { element!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await settle();
  };
  const node = (id: string) => container.querySelector(`[data-node-id="${id}"]`);
  const button = (text: string, within: Element = document.body) =>
    [...within.querySelectorAll("button, [role=radio]")].find((entry) => entry.textContent?.includes(text));
  const dialog = () => document.querySelector<HTMLElement>("[role=dialog]")!;

  beforeEach(() => {
    if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
    clearFridgeDataCache();
    clearPublished();
    vi.clearAllMocks();
    requests = [];
    const rows = new Map<string, number>([["pattern:jyun4-loi4", 3]]);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ url, method, body });
      if (url.endsWith("/api/sprout/graph/progress") && method === "PUT") {
        rows.set(body.node_id, body.mastery);
        return Response.json({ ...body, updated_at: "2026-12-23T00:00:00.000Z" });
      }
      if (url.endsWith("/api/sprout/graph/progress")) {
        const nodes = [...rows].map(([node_id, mastery]) => ({ node_id, mastery, updated_at: "2026-12-23T00:00:00.000Z" }));
        return Response.json({ nodes, due_node_ids: [] });
      }
      if (url.endsWith("/ticket")) {
        return Response.json({ base_url: "https://files.example/t/", expires_at: "2099-01-01T00:00:00Z" });
      }
      if (url.endsWith("/feed.json")) return Response.json(fixture("feed"));
      if (url.endsWith("/graph.json")) return Response.json(fixture("graph"));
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

  test("shows the starter graph with mastery, without a feed", async () => {
    await render(false);
    expect(node("pattern:kei4-sat6")?.getAttribute("aria-label")).toBe("其實, kei4 sat6, actually, Glue pattern, Unseen");
    expect(node("pattern:jyun4-loi4")?.getAttribute("data-level")).toBe("3");
    expect(node("pattern:qi2-shi2")).toBeNull();
    expect(node("word:cantonese:其實:kei4 sat6")).toBeNull();
    expect(container.textContent).toContain("Focus on next");
    expect(container.querySelector("[role=alert]")).toBeNull();
    expect(requests.every((request) => !request.url.includes("fridge"))).toBe(true);

    await click(node("pattern:kei4-sat6"));
    expect(dialog().textContent).toContain("其實 + what you really mean");
    expect(dialog().textContent).toContain("qí shí");
    expect(dialog().textContent).toContain("No clips use this yet.");
  });

  test("opens a node and jumps to its clip line and course lesson", async () => {
    await render();
    await click(node("pattern:kei4-sat6"));
    await click(button("The last egg waffle", dialog()));
    expect(onOpenClip).toHaveBeenCalledWith({ clipId: "egg-waffle-stand", lineId: "l1" });
    expect(document.querySelector("[role=dialog]")).toBeNull();

    await click(node("pattern:kei4-sat6"));
    await click(button("Learn more in original course", dialog()));
    expect(onOpenCourseLesson).toHaveBeenCalledWith(expect.objectContaining({ lessonId: "lesson-example", timestampSec: 90 }));
  });

  test("sets focus through the shell and filters to it", async () => {
    await render();
    await click(node("pattern:gong2-zan1"));
    await click(button("Set as focus", dialog()));
    expect(onPrefsChange).toHaveBeenLastCalledWith({ focus_node_ids: ["pattern:gong2-zan1"] });
    expect(button("In your focus", dialog())?.getAttribute("aria-pressed")).toBe("true");
    await click(dialog().querySelector("[aria-label='Close details']"));

    await click(button("My Focus", container));
    expect(node("pattern:gong2-zan1")?.getAttribute("aria-label")).toContain("in focus");
    expect(node("pattern:kei4-sat6")).not.toBeNull();
    expect(node("pattern:syun3-laa1")).toBeNull();
  });

  test("says a word, or the example for a two-part pattern, and refreshes after", async () => {
    await render(false);
    await click(node("pattern:kei4-sat6"));
    await click(button("Say it", dialog()));
    expect(onShadow).toHaveBeenLastCalledWith(expect.objectContaining({ text: "其實", nodeIds: ["pattern:kei4-sat6"] }));
    expect(document.querySelector("[role=dialog]")).toBeNull();
    await click(node("pattern:hou2-ci5-gam2"));
    await click(button("Say it", dialog()));
    const request = onShadow.mock.lastCall![0];
    expect(request).toMatchObject({ text: "好似發夢噉。", nodeIds: ["pattern:hou2-ci5-gam2"] });
    const before = requests.length;
    await act(async () => request.onProgress());
    expect(requests.slice(before).map((entry) => entry.url)).toEqual(["/api/sprout/graph/progress"]);
  });

  test("saves mastery for a pattern and its word", async () => {
    await render();
    await click(node("pattern:kei4-sat6"));
    await click(button("Spoken", dialog()));
    expect(requests.filter((request) => request.method === "PUT").map((request) => request.body)).toEqual([
      { node_id: "pattern:kei4-sat6", mastery: 2 },
      { node_id: "word:cantonese:其實:kei4 sat6", mastery: 2 },
    ]);
    expect(node("pattern:kei4-sat6")?.getAttribute("data-level")).toBe("2");
  });

  test("says so when review history keeps the level higher", async () => {
    await render(false);
    await click(node("pattern:kei4-sat6"));
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (init?.method === "PUT") return Response.json({ node_id: "pattern:kei4-sat6", mastery: 3, updated_at: "2026-12-23T00:00:00.000Z" });
      return Response.json({ nodes: [], due_node_ids: [] });
    });
    await click(button("Recognized", dialog()));
    expect(dialog().querySelector("[role=alert]")?.textContent).toContain("keep this higher");
  });

  test("offers every node in a list and narrows it with the chips", async () => {
    await render();
    await click(button("List", container));
    await click(button("Tone Pairs", container));
    expect(node("tone_pair:buy-or-sell-tones")).not.toBeNull();
    expect(node("pattern:kei4-sat6")).toBeNull();
    await click(node("tone_pair:buy-or-sell-tones"));
    expect(dialog().textContent).toContain("maai5");
    expect(dialog().textContent).toContain("maai6");
  });

  test("says when progress cannot be loaded and retries", async () => {
    const fetcher = vi.mocked(fetch);
    fetcher.mockImplementationOnce(async () => Response.json({ detail: "no" }, { status: 500 }));
    await render(false);
    expect(container.querySelector("[role=alert]")?.textContent).toContain("Your progress could not be loaded.");
    await click(button("Retry", container));
    expect(container.querySelector("[role=alert]")).toBeNull();
  });
});
