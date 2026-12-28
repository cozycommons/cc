import { readFileSync } from "node:fs";
import { act as reactAct } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultDisplayOpts, defaultUserPrefs } from "../../src/contracts/defaults.ts";
import type { FridgeLibraryItem } from "./api";
import { Avatar, avatarIds } from "./Avatar";
import { CoursesView } from "./components/CoursesView";
import { clearFridgeDataCache } from "./fridgeData";
import { courseLibraries, newestPerLabel } from "./libraries";
import { clearPublished } from "./graph/feed";
import { loadPlace, savePlace, tabKeys } from "./navigation";
import { count } from "./original/courses";
import SproutApp from "./SproutApp";
import { Surface } from "./theme/Surface";
import { tones, type SurfaceName } from "./tone/palette";
import { RubyText, RubyWord } from "./tone/RubyText";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function act(run: () => unknown): Promise<void> {
  await reactAct(async () => { await run(); });
  await reactAct(async () => { await vi.dynamicImportSettled(); });
}

const surfacesCss = readFileSync("frontend/src/theme/surfaces.css", "utf8");
const USER = "10000000-0000-4000-8000-00000000000a";
const LESSON = "20000000-0000-4000-8000-000000000002";
const state = {
  user_id: USER,
  user_prefs: { ...defaultUserPrefs, onboarding_completed: true },
  prefs: { primary_lane: "cantonese", bridge_visible: true, script_mode: "traditional", local_plugin_url: "", updated_at: "" },
  level_profiles: {},
  ear_cards: [],
  tutor_sessions: [],
  completed_lessons: ["l-done"],
  stats: { total_cards: 0, due_cards: 0, mastered_cards: 0, total_reviews: 0, personal_corpus_count: 0, open_phrase_packs: 0 },
};

function library(label: string, published_at = "2026-12-20T00:00:00Z", library_id = label): FridgeLibraryItem {
  return { library_id, label, kind: "media", entry: "", app: "sprout", member_count: 1, bytes: 1, published_at };
}

function surfaceVars(surface: SurfaceName, lane: "cantonese" | "mandarin"): Record<string, string> {
  const base = surfacesCss.match(new RegExp(`\\[data-surface="${surface}"\\] \\{([^}]*)\\}`))?.[1] ?? "";
  const jade = surfacesCss.match(/\[data-surface="paper"\]\[data-lane="mandarin"\][^{]*\{([^}]*)\}/)?.[1];
  expect(jade).toBeTruthy();
  const block = surface === "paper" && lane === "mandarin" ? base + jade : base;
  return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{3,6});/gi)].map((match) => [match[1], match[2]]));
}

function luminance(hex: string): number {
  const full = hex.length === 4 ? hex.replace(/[0-9a-f]/gi, "$&$&") : hex;
  const [r, g, b] = [1, 3, 5].map((start) => {
    const value = parseInt(full.slice(start, start + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

describe("saved place", () => {
  beforeEach(() => window.sessionStorage.clear());

  test.each(tabKeys)("a reload keeps the %s tab", (tab) => {
    savePlace({ tab, section: "practice" });
    expect(loadPlace()).toEqual({ tab, section: "practice" });
  });

  test("an unknown place is ignored", () => {
    for (const raw of ["toString", "library/roadmap", ""]) {
      window.sessionStorage.setItem("sprout:place", raw);
      expect(loadPlace(), raw).toBeNull();
    }
  });
});

test("one of something is singular", () => {
  expect([count(1, "stop"), count(2, "stop"), count(0, "section")]).toEqual(["1 stop", "2 stops", "0 sections"]);
});

describe("Fridge libraries", () => {
  test("keeps only the newest library for each label", () => {
    const items = [
      library("canto-101", "2026-12-01T00:00:00Z", "old"),
      library("canto-101", "2026-12-20T00:00:00Z", "new"),
      library("sprout-pdfs"),
    ];
    expect(newestPerLabel(items).map((item) => item.library_id)).toEqual(["new", "sprout-pdfs"]);
  });

  test("leaves the feed, dictionary and data libraries out of courses", () => {
    const items = ["sprout-watch-feed", "sprout-dict", "sprout-packs", "sprout-corpus", "sprout-movies-tv", "sprout-show-units", "course-layout", "canto-101"];
    expect(courseLibraries(items.map((label) => library(label))).map((item) => item.label)).toEqual(["canto-101"]);
  });
});

describe("colors", () => {
  test.each([
    ["theater", "cantonese"],
    ["paper", "cantonese"],
    ["paper", "mandarin"],
  ] as const)("text on %s in %s has at least 4.5:1 contrast", (surface, lane) => {
    const vars = surfaceVars(surface, lane);
    const inks: [string, string][] = [
      ["text", vars.text],
      ["dim", vars.dim],
      ["accent", vars.crimson ?? vars.accent],
      ...Object.values(tones).flat().map((tone): [string, string] => [tone.name, tone.color[surface]]),
    ];
    for (const background of ["bg", "card"]) {
      for (const [name, ink] of inks) {
        expect(contrast(ink, vars[background]), `${name} on ${background}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(contrast(vars["on-accent"], vars.crimson ?? vars.accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(vars.crimson ?? vars.accent, vars["accent-soft"])).toBeGreaterThanOrEqual(4.5);
  });

});

describe("shell", () => {
  let container: HTMLDivElement;
  let root: Root;
  let libraries: FridgeLibraryItem[];
  let requests: { path: string; method: string; body: unknown }[];
  let prefsStatus: number;
  let laneStatus: number;

  beforeEach(() => {
    if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState(null, "", "/");
    clearFridgeDataCache();
    clearPublished();
    libraries = [];
    requests = [];
    prefsStatus = 200;
    laneStatus = 200;
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("CSS", { escape: (name: string) => name, supports: () => false });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      requests.push({ path: url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith("/api/sprout/state")) return Response.json(state);
      if (url.endsWith("/api/sprout/phrase-packs")) return Response.json({ license: "", packs: [] });
      if (url.endsWith("/api/sprout/open-bank")) {
        return Response.json({ license: "CC-BY", minimal_pairs: { cantonese: [], mandarin: [] }, learn_shelf: [] });
      }
      if (url.endsWith("/api/sprout/user-prefs")) {
        return method === "PATCH" && prefsStatus !== 200
          ? Response.json({ detail: "Could not save" }, { status: prefsStatus })
          : Response.json({ onboarding_completed: true });
      }
      if (url.endsWith("/api/sprout/prefs")) {
        return laneStatus === 200
          ? Response.json({ ...state.prefs, ...JSON.parse(String(init?.body)) })
          : Response.json({ detail: "Could not save" }, { status: laneStatus });
      }
      if (url.endsWith("/_commons/fridge/library")) return Response.json({ items: libraries });
      if (url.endsWith("/ticket")) return Response.json({ base_url: "https://files.example/c/", expires_at: "2099-01-01T00:00:00Z" });
      if (url.endsWith("/members")) return Response.json({ members: [], next: null });
      if (url === "https://files.example/c/catalog.json") {
        return Response.json({
          version: 2,
          courses: [{
            id: "c-1", rank: 0, title: "Foundations", fridgeLabel: "sprout-videos",
            lessons: ["l-1", LESSON].map((id, order) => ({
              id, title: `Lesson ${id}`, order, week: 0, sourceModule: "Start", available: true, pdfs: [],
              videos: [{ id: `v-${id}`, mediaId: id, title: id, seconds: 60, bytes: 1, fridgePath: `videos/${id}.mp4` }],
            })),
          }],
        });
      }
      return Response.json({ items: [], total: 0, open_matches: [] });
    }));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const render = () => act(async () => root.render(<SproutApp />));
  const selected = () =>
    [...container.querySelectorAll('[role="tab"][aria-selected="true"]')].map((tab) => tab.textContent);
  const click = (selector: string) =>
    act(async () => {
      const target = container.querySelector<HTMLElement>(selector);
      expect(target, selector).toBeTruthy();
      target?.click();
    });

  test.each([false, true])("every new visit starts on Home (clips ready: %s)", async (clips) => {
    libraries = clips ? [library("sprout-watch-feed")] : [];
    await render();
    expect(selected()).toEqual(["Home"]);
    expect(container.textContent).toContain("Today's 3 bites");
    expect(container.querySelector(".sf-app")?.getAttribute("data-surface")).toBe("paper");
  });

  test("a reload comes back to the same place", async () => {
    window.sessionStorage.setItem("sprout:place", "library/corpus");
    await render();
    expect(selected()).toEqual(["Library", "My phrases"]);
    const words = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent === "Words");
    await act(async () => words?.click());
    expect(loadPlace()?.tab).toBe("words");
    expect(selected()).toEqual(["Words", "Words"]);
  });

  test("changing language changes the whole app, and goes back when it cannot be saved", async () => {
    await render();
    const app = () => container.querySelector(".sf-app")?.getAttribute("data-lane");
    const pick = (name: string) =>
      act(async () => [...container.querySelectorAll<HTMLElement>('[role="radio"]')].find((item) => item.textContent === name)?.click());
    expect(app()).toBe("cantonese");
    await pick("Mandarin");
    expect(app()).toBe("mandarin");
    expect(container.textContent).toContain("Taiwan Mandarin");
    expect(requests.find((request) => request.path.endsWith("/api/sprout/prefs"))?.body).toMatchObject({ primary_lane: "mandarin" });

    laneStatus = 500;
    await pick("Cantonese");
    expect(container.querySelector('[role="alert"]')).toBeTruthy();
    expect(app()).toBe("mandarin");
  });

  test("Courses shows nothing about the files behind it", async () => {
    window.sessionStorage.setItem("sprout:place", "library/courses");
    libraries = ["sprout-catalog", "sprout-videos", "sprout-show-units", "course-layout", "canto-101"].map((label) => library(label));
    await render();
    expect(container.textContent).toContain("Canto 101");
    expect(container.textContent).not.toMatch(/course-layout|show-units|sprout-|\.json|\.mp4|cache|warm|cold|hot\b/i);
  });

  test("Watch stays mounted but hidden once it has been opened", async () => {
    await render();
    expect(container.querySelector("#watch-heading")).toBeNull();
    const open = (name: string) =>
      act(async () => [...container.querySelectorAll<HTMLElement>(".sf-nav [role=tab]")].find((tab) => tab.textContent === name)?.click());
    await open("Watch");
    const heading = container.querySelector("#watch-heading");
    expect(heading).toBeTruthy();
    await open("Home");
    expect(container.querySelector("#watch-heading")).toBe(heading);
    expect(heading?.closest("[role=tabpanel]")?.hasAttribute("hidden")).toBe(true);
  });

  test.each(["/table/join/abc123", "/#/join/abc123"])("the invite link %s opens Home and leaves no token in the address", async (link) => {
    window.history.replaceState(null, "", link);
    await render();
    expect(selected()).toEqual(["Home"]);
    expect(window.location.pathname + window.location.hash).toBe("/");
    expect(container.textContent).toContain("Join the family");
  });

  test.each(["/table", "/journey"])("%s opens Home", async (link) => {
    window.history.replaceState(null, "", link);
    await render();
    expect(selected()).toEqual(["Home"]);
    expect(container.textContent).toContain("Study with family?");
  });

  test("every companion renders its own critter in the asked mood", async () => {
    await act(async () => root.render(avatarIds.map((id) => <Avatar key={id} id={id} size={56} mood="cheer" label={id} />)));
    for (const id of avatarIds) {
      const medallion = container.querySelector(`.sf-avatar[data-critter="${id}"]`);
      expect(medallion?.getAttribute("data-mood")).toBe("cheer");
      expect(medallion?.querySelector("svg, canvas, img, .critter"), id).toBeTruthy();
    }
  });

  test("opening the app never writes course progress", async () => {
    await render();
    expect(requests.filter((request) => request.path.includes("course-progress"))).toEqual([]);
    const writes = requests.filter((request) => request.method !== "GET" && request.path.includes("/api/sprout/"));
    expect(writes.map(({ path }) => path)).toEqual(["/api/sprout/bites/day"]);
  });

  test("display settings save only the changed option and roll back when saving fails", async () => {
    await render();
    await click('[aria-label="Settings"]');
    const contours = () => {
      const label = [...document.querySelectorAll("label")].find((item) => item.textContent === "Tone shapes");
      return document.getElementById(label?.htmlFor ?? "");
    };
    await act(async () => contours()?.click());
    expect(document.querySelector(".tn-text")?.getAttribute("data-contours")).toBe("true");
    expect(requests.find((request) => request.method === "PATCH")?.body).toEqual({ display_opts: { contours: true } });

    await act(async () => contours()?.click());
    expect(document.querySelector(".tn-text")?.getAttribute("data-contours")).toBe("false");

    prefsStatus = 500;
    await act(async () => contours()?.click());
    expect(container.querySelector('[role="alert"]')).toBeTruthy();
    expect(document.querySelector(".tn-text")?.getAttribute("data-contours")).toBe("false");
  });

  test("a lesson that is not in the catalog opens the course library with a notice", async () => {
    const target = { lessonId: "l-404" };
    await act(async () => root.render(
      <CoursesView
        lane="mandarin"
        libraries={[library("sprout-catalog"), library("sprout-videos")]}
        userId={USER}
        completedLessons={[]}
        onShadow={vi.fn()}
        onJumpSpeak={vi.fn()}
        target={target}
      />,
    ));
    expect(container.textContent).toContain("That lesson isn’t in your saved courses.");
    expect(container.textContent).toContain("Foundations");
    expect(container.querySelector('[data-testid="sprout-lesson-view"]')).toBeNull();
  });

  test("a course reference opens its lesson at the given second", async () => {
    const props = {
      lane: "mandarin" as const,
      libraries: [library("sprout-catalog"), library("sprout-videos")],
      userId: USER,
      completedLessons: ["l-1"],
      onToggleLessonDone: vi.fn(),
      onShadow: vi.fn(),
      onJumpSpeak: vi.fn(),
    };
    await act(async () => root.render(<CoursesView {...props} />));
    expect(container.querySelector('[data-testid="sprout-lesson-view"]')).toBeNull();

    const target = { lessonId: LESSON, timestampSec: 42 };
    await act(async () => root.render(<CoursesView {...props} target={target} />));
    expect(container.querySelector('[data-testid="sprout-lesson-view"]')?.textContent).toContain(`Lesson ${LESSON}`);
    expect(container.querySelector('[data-testid="sprout-studio-video"]')?.getAttribute("src")).toBe(
      `https://files.example/c/videos/${LESSON}.mp4#t=42`,
    );
    expect(props.onToggleLessonDone).not.toHaveBeenCalled();
  });

  test("the reading row stays in the layout in every reading mode", async () => {
    const word = { id: "w", text: "其實", syllables: [{ char: "其", reading: "kei4", tone: 4 }, { char: "實", reading: "sat6", tone: 6 }] };
    for (const readingMode of ["both", "reading", "hanzi"] as const) {
      await act(async () => root.render(
        <Surface name="theater">
          <RubyText opts={defaultDisplayOpts} readingMode={readingMode}><RubyWord lane="cantonese" word={word} /></RubyText>
        </Surface>,
      ));
      expect([...container.querySelectorAll(".tn-reading")].map((row) => row.textContent)).toEqual(["kei4", "sat6"]);
    }
    expect(surfacesCss).toMatch(/\[data-reading="hanzi"\] :is\(\.tn-reading, \.tn-mark\) \{\s*visibility: hidden;/);
    expect(container.querySelector<HTMLElement>("[data-surface]")?.style.getPropertyValue("--tone-cantonese-4")).toBe("#5AA9FF");
  });
});
