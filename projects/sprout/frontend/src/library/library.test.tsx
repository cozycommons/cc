import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import { act as reactAct } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { FridgeLibraryItem } from "../api";
import { CoursesView } from "../components/CoursesView";
import { FridgeCourses } from "../components/FridgeCourses";
import { FridgeVideo } from "../components/FridgeVideo";
import { ScreeningLibrary } from "../components/ScreeningLibrary";
import { loadDoneSet, writeStored } from "../courseProgress";
import { clearFridgeDataCache } from "../fridgeData";
import { learnerStorage } from "../learnerStorage";
import { clearScreening } from "../screening";
import { CourseCover } from "./CourseCover";
import {
  cleanDisplayTitle,
  cleanLibraryLabel,
  cleanMediaFileName,
  friendlyMediaError,
  isHiddenMediaPath,
} from "./displayText";
import { LibraryHub } from "./LibraryHub";
import {
  clearPlaybackPosition,
  extraMediaKey,
  lessonMediaKey,
  loadManualUndone,
  loadPlaybackPosition,
  loadPlaybackRate,
  recordManualLessonChoice,
  savePlaybackPosition,
  savePlaybackRate,
  showMediaKey,
} from "./playbackStore";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function act(run: () => unknown): Promise<void> {
  await reactAct(async () => {
    await run();
  });
}

const LEAK_RE =
  /sprout-|course-layout|\.mp4\b|\.mkv\b|\.pdf\b|\.vtt\b|\.json\b|\.html\b|\bcache\b|cache_full|\bwarm(?:ing)?\b|\bcold\b|\bhot\b|\bthaw(?:ing)?\b|\bfilling\b|\bqueued\b|\bticket\b|\bprefetch\b|\b(?:401|403|404|410|500|502|503|504)\b|videos\/|pdfs\/|thumbs\/|a1b2c3d4e5f6/i;

function assertNoLeaks(root: HTMLElement): void {
  expect(root.textContent ?? "").not.toMatch(LEAK_RE);
  for (const el of root.querySelectorAll("[aria-label], [title], [alt]")) {
    for (const attr of ["aria-label", "title", "alt"]) {
      const value = el.getAttribute(attr);
      if (value) expect(value, `${attr} on <${el.tagName}>`).not.toMatch(LEAK_RE);
    }
  }
}

function assertNoStoredSecrets(): void {
  for (let i = 0; i < window.localStorage.length; i += 1) {
    const key = window.localStorage.key(i) ?? "";
    const val = window.localStorage.getItem(key) ?? "";
    expect(key).not.toMatch(/https?:\/\/|ticket|base_url/i);
    expect(val).not.toMatch(/https?:\/\/|ticket|base_url|files\.example/i);
  }
}

function lib(label: string, kind: FridgeLibraryItem["kind"] = "media", id = label): FridgeLibraryItem {
  return {
    library_id: id,
    label,
    kind,
    entry: "",
    app: "sprout",
    member_count: 10,
    bytes: 1000,
    published_at: "2026-12-20T00:00:00Z",
  };
}

function setVideoProps(
  video: HTMLVideoElement,
  props: { currentTime?: number; duration?: number; paused?: boolean; muted?: boolean; playbackRate?: number },
): void {
  let current = props.currentTime ?? 0;
  let paused = props.paused ?? true;
  let muted = props.muted ?? false;
  let rate = props.playbackRate ?? 1;
  Object.defineProperty(video, "duration", { configurable: true, get: () => props.duration ?? 200 });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    get: () => current,
    set: (value: number) => {
      current = value;
    },
  });
  Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
  Object.defineProperty(video, "muted", {
    configurable: true,
    get: () => muted,
    set: (value: boolean) => {
      muted = value;
    },
  });
  Object.defineProperty(video, "playbackRate", {
    configurable: true,
    get: () => rate,
    set: (value: number) => {
      rate = value;
    },
  });
  video.play = vi.fn(async () => {
    paused = false;
  });
  video.pause = vi.fn(() => {
    paused = true;
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("display text sanitization", () => {
  test("strips file extensions, paths, internal labels and hashes while preserving real titles", () => {
    expect(cleanDisplayTitle("videos/01_tea_house.mp4", "Lesson")).toBe("01 tea house");
    expect(cleanDisplayTitle("week_1_guide.pdf", "Guide")).toBe("Week 1 guide");
    expect(cleanDisplayTitle("sprout-sample-course", "Course")).toBe("Sample Course");
    expect(cleanDisplayTitle("sprout-catalog-v2", "Course")).toBe("Course");
    expect(cleanDisplayTitle("course-layout", "Course")).toBe("Course");
    expect(cleanDisplayTitle("a1b2c3d4e5f6.mp4", "Lesson")).toBe("Lesson");
    expect(cleanDisplayTitle("550e8400-e29b-41d4-a716-446655440000.mp4", "Lesson")).toBe("Lesson");
    expect(cleanDisplayTitle("Sample Course - Foundations", "Course")).toBe("Sample Course - Foundations");
    expect(cleanDisplayTitle("Ordering Milk Tea", "Lesson")).toBe("Ordering Milk Tea");
    expect(cleanLibraryLabel("sprout-cantonese-basics", "Course")).toBe("Cantonese Basics");
    expect(cleanMediaFileName("unit1/lesson1.mp4", "Lesson")).toBe("Lesson1");
    expect(isHiddenMediaPath("videos/a1b2c3d4.mp4")).toBe(true);
    expect(isHiddenMediaPath("videos/550e8400-e29b-41d4-a716-446655440000.mp4")).toBe(true);
    expect(isHiddenMediaPath("videos/.DS_Store")).toBe(true);
    expect(isHiddenMediaPath("unit1/lesson1.mp4")).toBe(false);
  });

  test("maps all errors to plain copy without raw messages or status codes", () => {
    const raw = Object.assign(
      new Error("Fridge ticket expired (410) while loading videos/a1b2c3d4.mp4 cache_full"),
      { code: "other_503" },
    );
    for (const subject of ["video", "lesson", "pdf", "courses", "shows"] as const) {
      expect(friendlyMediaError(raw, subject)).not.toMatch(LEAK_RE);
    }
    expect(friendlyMediaError({ code: "cache_full" }, "video")).not.toMatch(LEAK_RE);
    expect(friendlyMediaError({ code: "too_large" }, "video")).not.toMatch(LEAK_RE);
  });
});

describe("playback store", () => {
  beforeEach(() => {
    window.localStorage.clear();
    learnerStorage.setLearner("user-a");
  });

  test("stores resume positions per user and lesson without ever storing URLs or tickets", () => {
    const k1 = lessonMediaKey("l1", "v1");
    const k2 = showMediaKey("show_1234567890");
    const k3 = extraMediaKey("lib-1", "unit1/lesson1.mp4");

    savePlaybackPosition("user-a", k1, 64, 240);
    savePlaybackPosition(null, k1, 15, 240);
    savePlaybackPosition("user-b", k1, 15, 240);
    savePlaybackPosition("user-a", k2, 120, 600);
    savePlaybackPosition("user-a", k3, 33, 180);

    expect(loadPlaybackPosition("user-a", k1)).toBe(64);
    expect(loadPlaybackPosition(null, k1)).toBe(15);
    expect(loadPlaybackPosition("user-b", k1)).toBe(0);
    expect(loadPlaybackPosition("user-a", k2)).toBe(120);
    expect(loadPlaybackPosition("user-a", k3)).toBe(33);

    savePlaybackPosition("user-a", "https://files.example/t/v.mp4", 40, 100);
    expect(loadPlaybackPosition("user-a", "https://files.example/t/v.mp4")).toBe(0);

    savePlaybackPosition("user-a", k1, 236, 240);
    expect(loadPlaybackPosition("user-a", k1)).toBe(0);

    clearPlaybackPosition("user-a", k2);
    expect(loadPlaybackPosition("user-a", k2)).toBe(0);

    savePlaybackRate("user-a", 1.5);
    expect(loadPlaybackRate("user-a")).toBe(1.5);
    expect(loadPlaybackRate("user-b")).toBe(1);

    recordManualLessonChoice("user-a", "l1", false);
    expect(loadManualUndone("user-a").has("l1")).toBe(true);
    recordManualLessonChoice("user-a", "l1", true);
    expect(loadManualUndone("user-a").has("l1")).toBe(false);

    assertNoStoredSecrets();
  });
});

describe("FridgeVideo player controls", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.clear();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
  });

  test("resumes saved position, changes speed, skips 10s, handles keyboard shortcuts and cancelable countdown", async () => {
    vi.useFakeTimers();
    const userId = "u-1301";
    learnerStorage.setLearner(userId);
    const key = lessonMediaKey("l-1", "v-1");
    savePlaybackPosition(userId, key, 45, 200);
    const onNext = vi.fn();
    const onNearEnd = vi.fn();

    await act(async () => {
      root.render(
        <FridgeVideo
          src="https://files.example/t/v1.mp4"
          testId="player"
          userId={userId}
          mediaKey={key}
          nextUp={{ label: "Next lesson", title: "Ordering milk tea", onPlay: onNext }}
          onNearEnd={onNearEnd}
          onReady={vi.fn()}
          onError={vi.fn()}
        />,
      );
    });

    const video = container.querySelector<HTMLVideoElement>('[data-testid="player"]');
    expect(video).toBeTruthy();
    setVideoProps(video!, { currentTime: 0, duration: 200 });

    await act(async () => {
      video!.dispatchEvent(new Event("loadedmetadata"));
    });
    expect(video!.currentTime).toBe(45);
    expect(container.textContent).toContain("Resumed at 0:45");

    const speedBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Playback speed 1.5x"]');
    await act(async () => speedBtn?.click());
    expect(video!.playbackRate).toBe(1.5);
    expect(loadPlaybackRate(userId)).toBe(1.5);

    const fwdBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Forward 10 seconds"]');
    const backBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Back 10 seconds"]');
    await act(async () => fwdBtn?.click());
    expect(video!.currentTime).toBe(55);
    await act(async () => backBtn?.click());
    expect(video!.currentTime).toBe(45);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true }));
    });
    expect(video!.play).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(video!.currentTime).toBe(55);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(video!.currentTime).toBe(45);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true }));
    });
    expect(video!.muted).toBe(true);

    const reqFs = vi.fn(async () => undefined);
    container.querySelector(".cl-player")!.requestFullscreen = reqFs;
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", bubbles: true }));
    });
    expect(reqFs).toHaveBeenCalledTimes(1);

    video!.currentTime = 185;
    await act(async () => {
      video!.dispatchEvent(new Event("timeupdate"));
    });
    expect(onNearEnd).toHaveBeenCalledTimes(1);

    await act(async () => {
      video!.dispatchEvent(new Event("ended"));
    });
    expect(container.textContent).toContain("Ordering milk tea");
    expect(container.textContent).toContain("Starting in 5s");
    expect(loadPlaybackPosition(userId, key)).toBe(0);

    const cancelBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Cancel");
    await act(async () => cancelBtn?.click());
    expect(container.textContent).not.toContain("Starting in");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(onNext).not.toHaveBeenCalled();

    await act(async () => {
      video!.dispatchEvent(new Event("ended"));
    });
    for (let s = 0; s < 5; s += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
    }
    expect(onNext).toHaveBeenCalledTimes(1);
    assertNoStoredSecrets();
  });

  test("shows slow state with retry that preserves playback position", async () => {
    vi.useFakeTimers();
    const onRetry = vi.fn();
    await act(async () => {
      root.render(
        <FridgeVideo
          src="https://files.example/t/v1.mp4"
          testId="player"
          userId="u-1302"
          mediaKey={lessonMediaKey("l-slow", "v-slow")}
          onReady={vi.fn()}
          onError={vi.fn()}
          onRetry={onRetry}
        />,
      );
    });

    const video = container.querySelector<HTMLVideoElement>('[data-testid="player"]')!;
    setVideoProps(video, { currentTime: 82, duration: 200 });
    await act(async () => {
      video.dispatchEvent(new Event("loadedmetadata"));
      video.dispatchEvent(new Event("timeupdate"));
      video.dispatchEvent(new Event("waiting"));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100);
    });
    expect(container.textContent).toContain("Taking longer than usual");
    const retryBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Try again");
    expect(retryBtn).toBeTruthy();
    await act(async () => retryBtn?.click());
    expect(onRetry).toHaveBeenCalledWith(82);
  });
});

describe("CourseLibrary, studio, shows and leak guards", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.clear();
    clearFridgeDataCache();
    clearScreening();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  test("renders covers when thumbnail is missing or broken, handles empty library and one course", async () => {
    await act(async () => {
      root.render(
        <CourseCover
          title="Everyday Cantonese"
          lane="cantonese"
          rank={0}
          imageUrl="https://files.example/missing.jpg"
        />,
      );
    });
    const img = container.querySelector("img");
    expect(img).toBeTruthy();
    await act(async () => {
      img?.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("Cantonese");
    expect(container.textContent).toContain("Everyday Cantonese");
    assertNoLeaks(container);

    await act(async () => {
      root.render(
        <CoursesView
          lane="cantonese"
          libraries={[]}
          userId="u-1303"
          completedLessons={[]}
          onShadow={vi.fn()}
          onJumpSpeak={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain("No courses here yet");
    expect(container.querySelector('[role="alert"]')).toBeNull();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/ticket")) {
          return Response.json({ base_url: "https://files.example/c/", expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url === "https://files.example/c/catalog.json") {
          return Response.json({ version: 2, courses: [] });
        }
        return Response.json({ members: [], next: null });
      }),
    );

    await act(async () => {
      root.render(
        <CoursesView
          lane="cantonese"
          libraries={[lib("sprout-catalog")]}
          userId="u-1303"
          completedLessons={[]}
          onShadow={vi.fn()}
          onJumpSpeak={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain("No courses here yet");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  test("supports search across courses, lessons and shows, status filters, Continue row, and lazy show loading", async () => {
    let screeningFetches = 0;
    const longTitle =
      "A very long course title about ordering morning dim sum and chatting with friendly market vendors across Hong Kong and Taipei every weekend";
    const catalog = {
      version: 2,
      courses: [
        {
          id: "c-canto",
          rank: 0,
          title: "Everyday Cantonese",
          fridgeLabel: "sprout-cantonese-one",
          lessons: [
            {
              id: "ck-1",
              title: "Ordering milk tea",
              order: 0,
              week: 0,
              sourceModule: "Market talk",
              available: true,
              videos: [{ id: "vk-1", mediaId: "m1", title: "Ordering milk tea", seconds: 180, bytes: 1, fridgePath: "videos/ck1.mp4", thumbPath: "" }],
            },
            {
              id: "ck-2",
              title: "Asking the price",
              order: 1,
              week: 0,
              sourceModule: "Market talk",
              available: true,
              videos: [{ id: "vk-2", mediaId: "m2", title: "Asking the price", seconds: 180, bytes: 1, fridgePath: "videos/ck2.mp4", thumbPath: "" }],
            },
          ],
        },
        {
          id: "c-done",
          rank: 1,
          title: longTitle,
          fridgeLabel: "sprout-canto-mando-one",
          lessons: [
            {
              id: "cd-1",
              title: "Four tones intro",
              order: 0,
              week: 0,
              sourceModule: "Basics",
              available: true,
              videos: [], pdfs: [{ id: "cd-1", title: "Word list", bytes: 1, fridgePath: "pdfs/cd-1.pdf" }],
            },
          ],
        },
        {
          id: "c-new",
          rank: 2,
          title: "Everyday Mandarin",
          fridgeLabel: "sprout-canto-mando-two",
          lessons: [
            {
              id: "cn-1",
              title: "Night market games",
              order: 0,
              week: 0,
              sourceModule: "Evening out",
              available: true,
              videos: [], pdfs: [{ id: "cn-1", title: "Word list", bytes: 1, fridgePath: "pdfs/cn-1.pdf" }],
            },
          ],
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/ticket")) {
          return Response.json({ base_url: "https://files.example/c/", expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url === "https://files.example/c/catalog.json") return Response.json(catalog);
        if (url === "https://files.example/c/screening.json") {
          screeningFetches += 1;
          return Response.json([
            { id: "sample_show_100", title: "Harbour Sunset", group: "Harbour Days", kind: "TV", file: "show1.mp4" },
          ]);
        }
        return Response.json({ members: [], next: null, items: [] });
      }),
    );

    learnerStorage.setLearner("u-1304");
    savePlaybackPosition("u-1304", lessonMediaKey("ck-1", "vk-1"), 75, 180);
    const onSectionChange = vi.fn();

    await act(async () => {
      root.render(
        <LibraryHub
          curriculum={null}
          section="courses"
          onSectionChange={onSectionChange}
          state={{
            user_id: "u-1304",
            user_prefs: defaultUserPrefs,
            prefs: { primary_lane: "cantonese", bridge_visible: true, script_mode: "traditional", local_plugin_url: "", updated_at: "" },
            level_profiles: {},
            ear_cards: [],
            tutor_sessions: [],
            completed_lessons: ["cd-1"],
            stats: { total_cards: 0, due_cards: 0, mastered_cards: 0, total_reviews: 0, personal_corpus_count: 0, open_phrase_packs: 0 },
          }}
          userId="u-1304"
          openBank={null}
          courseItems={[
            lib("sprout-catalog"),
            lib("sprout-cantonese-one"),
            lib("sprout-canto-mando-one"),
            lib("sprout-canto-mando-two"),
          ]}
          screening={lib("sprout-movies-tv")}
          corpusLibrary={null}
          courseTarget={null}
          showId={null}
          practice={<div />}
          onToggleLessonDone={vi.fn(async () => undefined)}
          onOpenWords={vi.fn()}
          onShadow={vi.fn()}
          onRefreshState={vi.fn(async () => undefined)}
        />,
      );
    });

    expect(screeningFetches).toBe(0);
    expect(container.textContent).toContain("Continue");
    expect(container.textContent).toContain("Resume at 1:15");
    expect(container.textContent).toContain(longTitle);
    assertNoLeaks(container);

    const clickFilter = async (name: string) => {
      const btn = [...container.querySelectorAll("button")].find((b) => b.textContent === name);
      expect(btn, name).toBeTruthy();
      await act(async () => btn?.click());
    };

    await clickFilter("Finished");
    expect(container.textContent).toContain(longTitle);
    expect(container.textContent).not.toContain("Everyday Mandarin");

    await clickFilter("Not started");
    expect(container.textContent).toContain("Everyday Mandarin");
    expect(container.textContent).not.toContain("Everyday Cantonese");

    await clickFilter("In progress");
    expect(container.textContent).toContain("Everyday Cantonese");
    expect(container.textContent).not.toContain("Everyday Mandarin");

    await clickFilter("All");

    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => setInputValue(search, "Harbour"));
    expect(screeningFetches).toBe(1);
    expect(container.textContent).toContain("Harbour Sunset");

    const showHit = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Harbour Sunset"));
    await act(async () => showHit?.click());
    expect(onSectionChange).toHaveBeenCalledWith("movies");
  });

  test("handles failing ticket requests with friendly retry that preserves position and never leaks codes or filenames", async () => {
    let failTicket = true;
    const onToggleDone = vi.fn();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/lib-cat/ticket")) {
          return Response.json({ base_url: "https://files.example/cat/", expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url === "https://files.example/cat/catalog.json") {
          return Response.json({
            version: 2,
            courses: [
              {
                id: "c-1",
                rank: 0,
                title: "sprout-cantonese-basics",
                fridgeLabel: "sprout-cantonese-basics",
                lessons: [
                  {
                    id: "l-dirty",
                    title: "videos/01_morning_tea.mp4",
                    order: 0,
                    week: 0,
                    sourceModule: "videos/a1b2c3d4e5f6.mp4",
                    available: true,
                    videos: [
                      {
                        id: "v-1",
                        mediaId: "m1",
                        title: "videos/01_morning_tea.mp4",
                        seconds: 120,
                        bytes: 1,
                        fridgePath: "videos/a1b2c3d4e5f6.mp4",
                        thumbPath: "",
                      },
                    ],
                    pdfs: [
                      {
                        id: "p-1",
                        title: "pdfs/morning_notes.pdf",
                        pages: 3,
                        bytes: 100,
                        fridgePath: "pdfs/morning_notes.pdf",
                      },
                    ],
                  },
                ],
              },
            ],
          });
        }
        if (url.includes("/lib-vid/ticket")) {
          if (failTicket) {
            return Response.json(
              { detail: "cache_full 503 ticket failed for videos/a1b2c3d4e5f6.mp4", code: "cache_full" },
              { status: 507 },
            );
          }
          return Response.json({ base_url: "https://files.example/vid/", expires_at: "2099-01-01T00:00:00Z" });
        }
        return Response.json({ members: [], next: null, items: [] });
      }),
    );

    const userId = "u-1305";
    learnerStorage.setLearner(userId);
    savePlaybackPosition(userId, lessonMediaKey("l-dirty", "v-1"), 52, 120);

    await act(async () => {
      root.render(
        <CoursesView
          lane="cantonese"
          libraries={[
            lib("sprout-catalog", "media", "lib-cat"),
            lib("sprout-cantonese-basics", "media", "lib-vid"),
          ]}
          userId={userId}
          completedLessons={[]}
          target={{ lessonId: "l-dirty" }}
          onToggleLessonDone={onToggleDone}
          onShadow={vi.fn()}
          onJumpSpeak={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[role="alert"]')).toBeTruthy();
    assertNoLeaks(container);

    failTicket = false;
    const retryBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Try again");
    expect(retryBtn).toBeTruthy();
    await act(async () => retryBtn?.click());

    const video = container.querySelector<HTMLVideoElement>('[data-testid="sprout-studio-video"]')!;
    expect(video).toBeTruthy();
    setVideoProps(video, { currentTime: 0, duration: 120 });
    await act(async () => {
      video.dispatchEvent(new Event("loadedmetadata"));
    });
    expect(video.currentTime).toBe(52);

    const labelled = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
    onToggleDone.mockImplementationOnce(async () => {
      writeStored(userId, "fridge-done", ["l-dirty", "l-later"]);
      throw new Error("busy");
    });
    await act(async () => labelled("Mark done")?.click());
    expect(labelled("Completed")).toBeUndefined();
    expect([...loadDoneSet(userId)]).toEqual(["l-later"]);
    await act(async () => labelled("Mark done")?.click());
    expect(onToggleDone).toHaveBeenLastCalledWith("l-dirty", "c-1", true);

    const completedBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Completed");
    await act(async () => completedBtn?.click());
    expect(onToggleDone).toHaveBeenLastCalledWith("l-dirty", "c-1", false);
    onToggleDone.mockClear();

    video.currentTime = 114;
    await act(async () => {
      video.dispatchEvent(new Event("timeupdate"));
      video.dispatchEvent(new Event("ended"));
    });
    expect(onToggleDone).not.toHaveBeenCalled();
    assertNoLeaks(container);
    assertNoStoredSecrets();
  });

  test("FridgeCourses and ScreeningLibrary leak no raw filenames, labels, cache words or status codes on error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/members")) {
          return Response.json({
            members: [
              { path: "videos/a1b2c3d4e5f6.mp4", size: 100, content_type: "video/mp4", state: "cold", bytes_ready: 0, pinned: false },
              { path: "unit1/daily_talk.mp4", size: 100, content_type: "video/mp4", state: "hot", bytes_ready: 100, pinned: false },
            ],
            next: null,
          });
        }
        if (url.endsWith("/ticket")) {
          return Response.json({ detail: "503 cache_full thawing sprout-movies-tv" }, { status: 507 });
        }
        return Response.json({ items: [] });
      }),
    );

    await act(async () => {
      root.render(<FridgeCourses items={[lib("sprout-daily-cantonese")]} userId="u-1306" />);
    });
    assertNoLeaks(container);
    const playBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Play Daily talk"]');
    expect(playBtn).toBeTruthy();
    await act(async () => playBtn?.click());
    expect(container.querySelector('[role="alert"]')).toBeTruthy();
    assertNoLeaks(container);

    await act(async () => {
      root.render(<ScreeningLibrary libraryId="lib-shows" openId={null} userId="u-1306" />);
    });
    expect(container.querySelector('[role="alert"]')).toBeTruthy();
    assertNoLeaks(container);
  });
});
