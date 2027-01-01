import React from "react";
import { createRoot } from "react-dom/client";
import { act as reactAct } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createAgent } from "@ui-sdk/react/agent";
import { defaultUserPrefs } from "../../src/contracts/defaults.ts";
import SproutApp from "./SproutApp";
import { registerSproutTools } from "./webmcp";
import { courseModels } from "./courseProgress";
import { findCatalogLibrary, type CatalogLesson } from "./roadmapModel";
import { asCourse, courseModel, roadLayout, roadRows, structure } from "./original/courses";
import { parseChatGptExportClientSide } from "./exportParser";
import { clearScreening } from "./screening";
import { clearFridgeDataCache, safeFridgeMemberUrl, searchFridgeCorpus } from "./fridgeData";
import { keptLibraries } from "./fridgeKeep";
import { learnerStorage } from "./learnerStorage";
import { SIGNED_OUT_EVENT } from "./steady";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function act(run: () => unknown): Promise<void> {
  await reactAct(async () => { await run(); });
  await reactAct(async () => { await vi.dynamicImportSettled(); });
}

const MOCK_STATE = {
  user_id: "10000000-0000-4000-8000-00000000000a",
  user_prefs: { ...defaultUserPrefs, onboarding_completed: true },
  prefs: {
    primary_lane: "cantonese",
    bridge_visible: true,
    script_mode: "traditional",
    local_plugin_url: "",
    updated_at: "2026-12-14T00:00:00Z",
  },
  level_profiles: {},
  ear_cards: [],
  tutor_sessions: [],
  stats: {
    total_cards: 0,
    due_cards: 0,
    mastered_cards: 0,
    total_reviews: 0,
    personal_corpus_count: 0,
    open_phrase_packs: 1,
  },
};

const MOCK_PACKS = {
  license: "CC-BY 2.0 (Tatoeba)",
  packs: [
    {
      id: "pack-l1-checkin",
      level: "L1",
      band: 1,
      title: "Checking In & Questions",
      focus: "Short everyday questions.",
      character_hooks: [{ char: "點解 / 為什麼", note: "Everyday Cantonese for why." }],
      license: "CC-BY 2.0 (Tatoeba)",
      saved_count: 0,
      mastered_count: 0,
      items: [
        {
          id: "tat-bridge-10756030",
          band: 1,
          canto_trad: "你講乜嘢呀？",
          canto_jyutping: "nei5 gong2 mat1 je5 aa3",
          canto_units: [
            ["你", "nei5"],
            ["講", "gong2"],
          ],
          mando_trad: "你說什麼？",
          mando_pinyin: "nǐ shuō shén me",
          mando_units: [
            ["你", "nǐ"],
            ["說", "shuō"],
          ],
          english: "What did you say?",
          bridge_notes: [{ canto: "講", mando: "說", kind: "verb", note: "講 ↔ 說" }],
          in_review: false,
          mastered: false,
        },
      ],
    },
  ],
};

const MOCK_BANK = {
  license: "CC-BY 2.0 (Tatoeba) + CC-BY 4.0 (HKCanCor) + Taiwan MOE TBCL",
  minimal_pairs: { cantonese: [], mandarin: [] },
  learn_shelf: [],
};

describe("Sprout frontend", () => {
  let container: HTMLDivElement;

  const openTab = async (name: string) => {
    const find = (wanted: string) =>
      Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find((el) => el.textContent === wanted);
    if (!find(name)) await act(async () => find("Library")?.click());
    const tab = find(name);
    expect(tab, `tab ${name}`).toBeTruthy();
    await act(async () => {
      tab?.click();
    });
  };

  beforeEach(() => {
    if (!Element.prototype.getAnimations) {
      Element.prototype.getAnimations = () => [];
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    window.localStorage.clear();
    window.sessionStorage.clear();
    clearScreening();
    clearFridgeDataCache();
    vi.stubGlobal("CSS", { escape: (name: string) => name, supports: () => false });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/sprout/health")) {
          return Response.json({ status: "ok", app: "sprout", user_id: "10000000-0000-4000-8000-00000000000a", role: "owner" });
        }
        if (url.endsWith("/api/sprout/state")) return Response.json(MOCK_STATE);
        if (url.endsWith("/api/sprout/phrase-packs")) return Response.json(MOCK_PACKS);
        if (url.endsWith("/api/sprout/open-bank")) return Response.json(MOCK_BANK);
        if (url.endsWith("/api/release/live")) return new Response("Not Found", { status: 404 });
        if (url.endsWith("/_commons/fridge/library")) return Response.json({ items: [] });
        if (url.endsWith("/api/sprout/brief")) return Response.json({ lane: "cantonese", profile: null, markdown: "# Brief" });
        if (url.includes("/api/sprout/corpus")) return Response.json({ items: [], total: 0, open_matches: [] });
        return Response.json({ ok: true });
      }),
    );
  });

  afterEach(() => {
    container.remove();
    vi.unstubAllGlobals();
  });

  test("keeps Practice and Courses in Library and exposes every place in the UI SDK agent snapshot", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<SproutApp />);
    });

    const brand = container.querySelector(".sf-brand");
    expect(brand?.textContent).toBe("Sprout");
    expect(brand?.querySelector("img[alt='']")?.getAttribute("src")).toBe("/sprout.svg");
    await openTab("Practice");
    expect(container.textContent).toContain("Checking In & Questions");
    expect(container.textContent).toContain("你講乜嘢呀？");
    expect(container.textContent).toContain("講 ↔ 說");
    expect(container.textContent).not.toContain("[object Object]");

    const snap = JSON.stringify(createAgent().snapshot());
    for (const name of ["Home", "Watch", "Words", "Library", "Courses", "Shows", "Practice", "My phrases"]) {
      expect(snap).toContain(name);
    }

    await openTab("Courses");
    expect(container.textContent).toContain("No courses here yet");
    expect(container.textContent).not.toMatch(/Roadmap|Coming soon/);

    await act(async () => {
      root.unmount();
    });
  });

  test("shares one show index across Home and Library and warms only the chosen video", async () => {
    const fallback = globalThis.fetch;
    const base = "https://files.example/fridge/c/test/";
    const calls: string[] = [];
    const warm: string[][] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/_commons/fridge/library")) {
        return Response.json({ items: [{ library_id: "media", label: "sprout-movies-tv", kind: "media", published_at: "2026-12-20T00:00:00Z" }] });
      }
      if (url.endsWith("/media/ticket")) {
        return Response.json({ base_url: base, expires_at: "2099-01-01T00:00:00Z" });
      }
      if (url.endsWith("/media/warm")) {
        warm.push(JSON.parse(String(init?.body)).paths);
        return Response.json({ items: [] });
      }
      if (url === base + "screening.json") return Response.json([
        { id: "sample_movie_1", title: "Market", group: "Family", kind: "Movie", file: "sample.mp4" },
        { id: "sample_show_2", title: "Morning", group: "Season 1", kind: "TV" },
      ]);
      return fallback(input, init);
    }));
    const root = createRoot(container);
    await act(async () => { root.render(<SproutApp />); });
    const click = async (text: string) => {
      const button = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(text));
      expect(button).toBeTruthy();
      await act(async () => { button?.click(); });
    };
    await openTab("Courses");
    expect(container.textContent).not.toContain("More of your courses");
    expect(warm).toEqual([]);
    await click("Browse shows and movies");
    expect(calls.filter((url) => url.endsWith("/screening.json"))).toHaveLength(1);
    expect(container.querySelector(".sf-app")?.hasAttribute("data-screening")).toBe(true);
    expect(container.textContent).not.toMatch(/sample\.mp4|drive\.google/);
    expect(warm).toEqual([]);
    expect(container.textContent).toContain("Morning");
    await click("Morning");
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.textContent).toContain("Use local video");
    await click("Play from Drive");
    expect(container.querySelector("iframe")?.src).toBe("https://drive.google.com/file/d/sample_show_2/preview");
    expect(warm).toEqual([]);
    await click("All shows");
    await click("Ready to play");
    expect(container.textContent).not.toContain("Morning");
    await click("Market");
    expect(warm).toEqual([["sample.mp4"]]);
    expect(container.querySelector("video")?.src).toBe(base + "sample.mp4");
    await click("All shows");
    expect(container.querySelector("video")).toBeNull();
    await act(async () => { root.unmount(); });
  });

  test("parses ChatGPT conversations.json strictly client-side and filters non-Chinese chats", () => {
    const sample = JSON.stringify([
      {
        id: "en-only",
        title: "Work notes",
        update_time: 1700000000,
        mapping: {
          n1: { message: { author: { role: "user" }, content: { parts: ["Just English text"] } } },
        },
      },
      {
        id: "hk-chat",
        title: "Cantonese ordering",
        update_time: 1700005000,
        mapping: {
          n1: {
            message: {
              author: { role: "assistant" },
              content: { parts: ["唔該我要一杯凍檸茶\n點解咁貴呀"] },
            },
          },
        },
      },
    ]);
    const parsed = parseChatGptExportClientSide(sample);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].detectedLane).toBe("cantonese");
    expect(parsed[0].chineseLineCount).toBe(2);
  });

  test("hydrates sprout-packs from Fridge, warms active pack MP3s, and excludes data libraries from Courses", async () => {
    const packsLibId = "11111111-1111-4111-8111-111111111111";
    const corpusLibId = "22222222-2222-4222-8222-222222222222";
    const packsTicketBase = "https://files.cozycommons.dev/fridge/c/packs_ticket/";
    const warmed: string[][] = [];
    const cards: unknown[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/sprout/health")) {
          return Response.json({ status: "ok", app: "sprout", user_id: "10000000-0000-4000-8000-00000000000a", role: "owner" });
        }
        if (url.endsWith("/api/sprout/cards")) cards.push(JSON.parse(String(init?.body)));
        if (url.endsWith("/api/sprout/state")) return Response.json(MOCK_STATE);
        if (url.endsWith("/api/sprout/phrase-packs")) return Response.json(MOCK_PACKS);
        if (url.endsWith("/api/sprout/open-bank")) return Response.json(MOCK_BANK);
        if (url.endsWith("/api/release/live")) return new Response("Not Found", { status: 404 });
        if (url.endsWith("/_commons/fridge/library")) {
          return Response.json({
            items: [
              {
                library_id: packsLibId,
                label: "sprout-packs",
                kind: "media",
                entry: "",
                app: "sprout",
                member_count: 145,
                bytes: 2_500_000,
                published_at: "2026-12-17T00:00:00Z",
              },
              {
                library_id: corpusLibId,
                label: "sprout-corpus",
                kind: "media",
                entry: "",
                app: "sprout",
                member_count: 3,
                bytes: 9_600_000,
                published_at: "2026-12-17T00:00:00Z",
              },
            ],
          });
        }
        if (url.endsWith(`/_commons/fridge/library/${packsLibId}/ticket`)) {
          return Response.json({
            base_url: packsTicketBase,
            expires_at: new Date(Date.now() + 300_000).toISOString(),
            content_origin_isolated: true,
          });
        }
        if (url.endsWith(`/_commons/fridge/library/${packsLibId}/warm`)) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { paths?: string[] };
          if (Array.isArray(body.paths)) warmed.push(body.paths);
          return Response.json({ items: (body.paths ?? []).map((p) => ({ path: p, state: "hot" })) });
        }
        if (url === `${packsTicketBase}packs.json`) {
          return Response.json({
            version: 1,
            packs: [
              {
                id: "fridge-pack-1",
                level: "L1",
                title: "Dim Sum Table",
                items: [
                  {
                    id: "fp-1",
                    canto_trad: "唔該加水",
                    canto_jyutping: "m4 goi1 gaa1 seoi2",
                    mando_trad: "麻煩加個熱水",
                    mando_pinyin: "má fán jiā ge rè shuǐ",
                    english: "Could we get more tea water?",
                    audio_canto_path: "audio/0123456789abcdef0123.mp3",
                    audio_mando_path: "audio/fedcba9876543210fedc.mp3",
                  },
                ],
              },
            ],
          });
        }
        return Response.json({ ok: true });
      }),
    );

    const root = createRoot(container);
    await act(async () => {
      root.render(<SproutApp />);
    });

    await openTab("Practice");
    expect(container.textContent).toContain("YOUR PHRASE PACKS");
    expect(container.textContent).toContain("Dim Sum Table");
    expect(container.textContent).toContain("Play clip");
    expect(warmed.flat()).toContain("audio/0123456789abcdef0123.mp3");

    const add = [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Review");
    await act(async () => add?.click());
    expect(cards).toMatchObject([{ source_kind: "phrase-pack", source_id: "fp-1", pack_id: "fridge-pack-1" }]);

    await openTab("Courses");
    expect(container.textContent).toContain("No courses here yet");
    expect(container.textContent).not.toContain("sprout-packs");
    expect(container.textContent).not.toContain("sprout-corpus");

    await act(async () => {
      root.unmount();
    });
  });

  test("renders open packs while sprout-packs is still thawing, then upgrades to Fridge packs", async () => {
    const packsLibId = "33333333-3333-4333-8333-333333333333";
    const packsTicketBase = "https://files.cozycommons.dev/fridge/c/cold_packs_ticket/";
    let releasePacksJson: (response: Response) => void = () => undefined;
    const packsJson = new Promise<Response>((resolve) => {
      releasePacksJson = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/sprout/health")) {
          return Response.json({ status: "ok", app: "sprout", user_id: "10000000-0000-4000-8000-00000000000b", role: "owner" });
        }
        if (url.endsWith("/api/sprout/state")) return Response.json({ ...MOCK_STATE, user_id: "10000000-0000-4000-8000-00000000000b" });
        if (url.endsWith("/api/sprout/phrase-packs")) return Response.json(MOCK_PACKS);
        if (url.endsWith("/api/sprout/open-bank")) return Response.json(MOCK_BANK);
        if (url.endsWith("/api/release/live")) return new Response("Not Found", { status: 404 });
        if (url.endsWith("/_commons/fridge/library")) {
          return Response.json({
            items: [
              {
                library_id: packsLibId,
                label: "sprout-packs",
                kind: "media",
                entry: "",
                app: "sprout",
                member_count: 145,
                bytes: 2_500_000,
                published_at: "2026-12-17T00:00:00Z",
              },
            ],
          });
        }
        if (url.endsWith(`/_commons/fridge/library/${packsLibId}/ticket`)) {
          return Response.json({
            base_url: packsTicketBase,
            expires_at: new Date(Date.now() + 300_000).toISOString(),
            content_origin_isolated: true,
          });
        }
        if (url === `${packsTicketBase}packs.json`) return packsJson;
        return Response.json({ items: [] });
      }),
    );

    const root = createRoot(container);
    await act(async () => {
      root.render(<SproutApp />);
    });

    await openTab("Practice");
    expect(container.textContent).toContain("Checking In & Questions");
    expect(container.textContent).not.toContain("YOUR PHRASE PACKS");

    await act(async () => {
      releasePacksJson(
        Response.json({
          version: 1,
          packs: [
            {
              id: "cold-pack-1",
              level: "L1",
              title: "Dim Sum Table",
              items: [{ id: "cp-1", canto_trad: "唔該加水", english: "Could we get more tea water?" }],
            },
          ],
        }),
      );
    });

    expect(container.textContent).toContain("YOUR PHRASE PACKS");
    expect(container.textContent).toContain("Dim Sum Table");

    await act(async () => {
      root.unmount();
    });
  });

  test("searches sprout-corpus in-browser from Fridge and blocks unsafe Fridge member paths", async () => {
    const corpusLibId = "33333333-3333-4333-8333-333333333333";
    const corpusTicketBase = "https://files.cozycommons.dev/fridge/c/corpus_ticket/";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/sprout/health")) {
          return Response.json({ status: "ok", app: "sprout", user_id: "10000000-0000-4000-8000-00000000000a", role: "owner" });
        }
        if (url.endsWith("/api/sprout/state")) return Response.json(MOCK_STATE);
        if (url.endsWith("/api/sprout/phrase-packs")) return Response.json(MOCK_PACKS);
        if (url.endsWith("/api/sprout/open-bank")) return Response.json(MOCK_BANK);
        if (url.endsWith("/api/release/live")) return new Response("Not Found", { status: 404 });
        if (url.endsWith("/api/sprout/brief")) return Response.json({ lane: "cantonese", profile: null, markdown: "# Brief" });
        if (url.includes("/api/sprout/corpus")) return Response.json({ items: [], total: 0, open_matches: [] });
        if (url.endsWith("/_commons/fridge/library")) {
          return Response.json({
            items: [
              {
                library_id: corpusLibId,
                label: "sprout-corpus",
                kind: "media",
                entry: "",
                app: "sprout",
                member_count: 3,
                bytes: 9_600_000,
                published_at: "2026-12-17T00:00:00Z",
              },
            ],
          });
        }
        if (url.endsWith(`/_commons/fridge/library/${corpusLibId}/ticket`)) {
          return Response.json({
            base_url: corpusTicketBase,
            expires_at: new Date(Date.now() + 300_000).toISOString(),
            content_origin_isolated: true,
          });
        }
        if (url === `${corpusTicketBase}cantonese.json`) {
          return Response.json([
            { id: "c-1", b: 1, t: "唔該一杯凍檸茶", r: "m4 goi1 jat1 bui1 dung3 ning4 caa4", e: "One iced lemon tea please", s: "hambaanglaang" },
            { id: "c-2", b: 2, t: "今日天氣好熱", r: "gam1 jat6 tin1 hei3 hou2 jit6", e: "Weather is hot today", s: "tatoeba" },
          ]);
        }
        return Response.json({ ok: true });
      }),
    );

    const root = createRoot(container);
    await act(async () => {
      root.render(<SproutApp />);
    });

    await openTab("My phrases");

    const searchInput = container.querySelector('input[aria-label="Search phrases"]') as HTMLInputElement;
    expect(searchInput).toBeTruthy();
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      nativeInputValueSetter?.call(searchInput, "凍檸茶");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const searchForm = searchInput.closest("form");
    await act(async () => {
      searchForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(container.textContent).toContain("MORE EXAMPLES");
    expect(container.textContent).toContain("唔該一杯凍檸茶");
    expect(container.textContent).toContain("Save phrase");

    expect(safeFridgeMemberUrl(corpusTicketBase, "../secret.json")).toBeUndefined();
    expect(safeFridgeMemberUrl(corpusTicketBase, "/etc/passwd")).toBeUndefined();
    expect(safeFridgeMemberUrl(corpusTicketBase, "audio\\clip.mp3")).toBeUndefined();
    expect(safeFridgeMemberUrl(corpusTicketBase, "audio/clip.mp3")).toBe(`${corpusTicketBase}audio/clip.mp3`);
    expect(searchFridgeCorpus([{ id: "1", b: 1, t: "你好", r: "nei5 hou2", e: "hello", s: "open" }], "cantonese", "hello")).toHaveLength(1);

    await act(async () => {
      root.unmount();
    });
  });

  test("loads app-scoped Fridge courses, warms cold lessons, and plays with matching VTT subtitles", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let members = [
      { path: "unit1/lesson1.mp4", size: 200_000_000, content_type: "video/mp4", state: "cold", bytes_ready: 0, pinned: false },
      { path: "unit1/lesson1.vtt", size: 1200, content_type: "text/vtt", state: "cold", bytes_ready: 0, pinned: false },
    ];
    const warmed: string[][] = [];
    const ticketBase = "https://api.cozycommons.dev/fridge/c/v2_ticket_abc/";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/api/sprout/health")) {
          return Response.json({ status: "ok", app: "sprout", user_id: "u1", role: "owner" });
        }
        if (url.endsWith("/api/sprout/state")) return Response.json({ ...MOCK_STATE, user_id: "u1" });
        if (url.endsWith("/api/sprout/phrase-packs")) return Response.json(MOCK_PACKS);
        if (url.endsWith("/api/sprout/open-bank")) return Response.json(MOCK_BANK);
        if (url.endsWith("/api/release/live")) return new Response("Not Found", { status: 404 });
        if (url.endsWith("/_commons/fridge/library")) {
          return Response.json({
            items: [
              {
                library_id: "lib-canto-1",
                label: "canto-101",
                kind: "media",
                entry: "",
                app: "sprout",
                member_count: 2,
                bytes: 200_001_200,
                published_at: "2026-12-16T00:00:00Z",
              },
            ],
          });
        }
        if (url.endsWith("/_commons/fridge/library/lib-canto-1/members")) {
          return Response.json({ members, next: null });
        }
        if (url.endsWith("/_commons/fridge/library/lib-canto-1/ticket")) {
          return Response.json({ base_url: ticketBase, expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url.endsWith("/_commons/fridge/library/lib-canto-1/warm")) {
          const body = JSON.parse(String(init?.body || "{}")) as { paths: string[] };
          warmed.push(body.paths);
          members = members.map((m) => (body.paths.includes(m.path) ? { ...m, state: "queued" } : m));
          return Response.json({ items: body.paths.map((p) => ({ path: p, state: "queued" })) });
        }
        return Response.json({ ok: true });
      }),
    );

    const root = createRoot(container);
    await act(async () => {
      root.render(<SproutApp />);
    });

    await openTab("Courses");

    expect(container.textContent).toContain("More of your courses");
    expect(container.textContent).toContain("Canto 101");
    expect(container.textContent).not.toMatch(/canto-101|lesson1\.|\.mp4|cold/);

    const playBtn = container.querySelector('button[aria-label="Play Lesson1"]') as HTMLButtonElement | null;
    expect(playBtn).toBeTruthy();
    await act(async () => {
      playBtn?.click();
    });

    expect(warmed).toEqual([["unit1/lesson1.mp4", "unit1/lesson1.vtt"]]);
    const coldVideo = container.querySelector('[data-testid="sprout-fridge-video"]');
    expect(coldVideo?.getAttribute("src")).toBe(`${ticketBase}unit1/lesson1.mp4`);
    expect(container.textContent).toContain("Fetching video…");

    await act(async () => {
      coldVideo?.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector('[data-testid="sprout-fridge-video"]')).toBeNull();
    expect(container.textContent).toContain("Getting this lesson out of the Fridge");

    members = members.map((m) => ({
      ...m,
      state: "filling",
      bytes_ready: Math.floor(m.size / 2),
    }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100);
    });

    const video = container.querySelector('[data-testid="sprout-fridge-video"]') as HTMLVideoElement | null;
    expect(video).toBeTruthy();
    expect(video?.getAttribute("src")).toBe(`${ticketBase}unit1/lesson1.mp4`);
    const track = video?.querySelector("track");
    expect(track?.getAttribute("src")).toBe(`${ticketBase}unit1/lesson1.vtt`);

    await act(async () => {
      root.unmount();
    });
    vi.useRealTimers();
  });

  test("launches interactive HTML Fridge courses only on an isolated content origin", async () => {
    let isolated = false;
    const warmed: string[][] = [];
    let members = [
      { path: "index.html", size: 4200, content_type: "text/html", state: "cold", bytes_ready: 0, pinned: false },
      { path: "assets/app.js", size: 12000, content_type: "application/javascript", state: "cold", bytes_ready: 0, pinned: false },
    ];
    const openedTabs: Array<{ opener: unknown; location: { href: string }; closed: boolean; close: () => void }> = [];
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => {
      const tab = {
        opener: window,
        location: { href: "" },
        closed: false,
        close() {
          this.closed = true;
        },
      };
      openedTabs.push(tab);
      return tab as unknown as Window;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/api/sprout/health")) {
          return Response.json({ status: "ok", app: "sprout", user_id: "u1", role: "owner" });
        }
        if (url.endsWith("/api/sprout/state")) return Response.json({ ...MOCK_STATE, user_id: "u1" });
        if (url.endsWith("/api/sprout/phrase-packs")) return Response.json(MOCK_PACKS);
        if (url.endsWith("/api/sprout/open-bank")) return Response.json(MOCK_BANK);
        if (url.endsWith("/api/release/live")) return new Response("Not Found", { status: 404 });
        if (url.endsWith("/_commons/fridge/library")) {
          return Response.json({
            items: [
              {
                library_id: "lib-site-1",
                label: "tone-trainer-web",
                kind: "site",
                entry: "index.html",
                app: "sprout",
                member_count: 2,
                bytes: 16200,
                published_at: "2026-12-16T00:00:00Z",
              },
            ],
          });
        }
        if (url.endsWith("/_commons/fridge/library/lib-site-1/members")) {
          return Response.json({ members, next: null });
        }
        if (url.endsWith("/_commons/fridge/library/lib-site-1/ticket")) {
          return Response.json({
            base_url: isolated
              ? "https://files.cozycommons.dev/fridge/c/v2_site_tok/"
              : "https://api.cozycommons.dev/fridge/c/v2_site_tok/",
            expires_at: "2099-01-01T00:00:00Z",
            content_origin_isolated: isolated,
          });
        }
        if (url.endsWith("/_commons/fridge/library/lib-site-1/warm")) {
          const body = JSON.parse(String(init?.body || "{}")) as { paths: string[] };
          warmed.push(body.paths);
          members = members.map((m) => (body.paths.includes(m.path) ? { ...m, state: "queued" } : m));
          return Response.json({ items: body.paths.map((p) => ({ path: p, state: "queued" })) });
        }
        return Response.json({ ok: true });
      }),
    );

    const root = createRoot(container);
    await act(async () => {
      root.render(<SproutApp />);
    });

    await openTab("Courses");

    const openBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Open course"),
    ) as HTMLButtonElement | undefined;
    expect(openBtn).toBeTruthy();

    // Without isolated content origin: closes tab and shows notice.
    await act(async () => {
      openBtn?.click();
    });
    expect(openedTabs).toHaveLength(1);
    expect(openedTabs[0].opener).toBeNull();
    expect(openedTabs[0].closed).toBe(true);
    expect(container.textContent).toContain("This course cannot open here yet.");

    // Remount with isolated content origin enabled: warms entry and opens files.cozycommons.dev.
    isolated = true;
    await act(async () => {
      root.unmount();
    });
    const root2 = createRoot(container);
    await act(async () => {
      root2.render(<SproutApp />);
    });
    await openTab("Courses");
    const openBtn2 = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Open course"),
    ) as HTMLButtonElement | undefined;
    await act(async () => {
      openBtn2?.click();
    });

    expect(warmed).toEqual([["index.html"]]);
    expect(openedTabs).toHaveLength(2);
    expect(openedTabs[1].opener).toBeNull();
    expect(openedTabs[1].closed).toBe(false);
    expect(openedTabs[1].location.href).toBe("https://files.cozycommons.dev/fridge/c/v2_site_tok/index.html");

    openSpy.mockRestore();
    await act(async () => {
      root2.unmount();
    });
  });

  test("a busy server shows a friendly screen, never a status code, and opens once it recovers", async () => {
    vi.useFakeTimers();
    const healthy = globalThis.fetch;
    let down = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      down ? new Response("Service Unavailable", { status: 503 }) : healthy(input, init)));
    const root = createRoot(container);
    await act(async () => root.render(<SproutApp />));
    await act(async () => vi.advanceTimersByTimeAsync(1_500));
    expect(container.textContent).toContain("Sprout is taking a moment");
    expect(container.textContent).not.toMatch(/503|Request failed/);
    expect(container.querySelector('[role="tab"]')).toBeNull();

    down = false;
    await act(async () => vi.advanceTimersByTimeAsync(4_100));
    vi.useRealTimers();
    await act(async () => vi.dynamicImportSettled());
    expect(container.textContent).not.toContain("Sprout is taking a moment");
    expect(container.querySelectorAll('[role="tab"]').length).toBeGreaterThan(3);
    await act(async () => root.unmount());
  });

  test("browser back walks through places, and closes an open sheet before leaving one", async () => {
    const root = createRoot(container);
    await act(async () => root.render(<SproutApp />));
    const places = () => window.history.state?.place;
    const back = (place: string) =>
      act(async () => window.dispatchEvent(new PopStateEvent("popstate", { state: { place } })));
    const selected = () =>
      [...container.querySelectorAll('.sf-nav [role="tab"][aria-selected="true"]')].map((tab) => tab.textContent);

    expect(places()).toBe("journey/courses");
    await openTab("Words");
    expect(places()).toBe("words/courses");
    await act(async () => container.querySelector<HTMLElement>('[aria-label="Settings"]')?.click());
    await act(async () => vi.dynamicImportSettled());
    const sheet = () => document.querySelector('[aria-label="Close settings"]');
    expect(sheet()).toBeTruthy();

    await back("journey/courses");
    expect(sheet()).toBeNull();
    expect(selected()).toEqual(["Words"]);

    await back("journey/courses");
    expect(selected()).toEqual(["Home"]);
    await act(async () => root.unmount());
  });

  test("prompts signed-out visitors to sign in via /_commons/login on 401", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ detail: "Authentication required" }, { status: 401 })),
    );

    const root = createRoot(container);
    await act(async () => {
      root.render(<SproutApp />);
    });

    const link = container.querySelector('a[href="/_commons/login"]');
    expect(link).toBeTruthy();
    expect(link?.textContent).toContain("Sign in with Cozy Commons");

    await act(async () => {
      root.unmount();
    });
  });

  test("a boot retry queued before a 401 never signs the learner back in", async () => {
    const healthy = globalThis.fetch;
    const busy = () => new Response("Service Unavailable", { status: 503, headers: { "Retry-After": "5" } });
    let answerState: () => Response | Promise<Response> = busy;
    let stateRequests = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith("/api/sprout/state")) return healthy(input, init);
      stateRequests += 1;
      return answerState();
    }));
    const setLearner = vi.spyOn(learnerStorage, "setLearner");
    const root = createRoot(container);
    await act(async () => root.render(<SproutApp />));
    expect(container.textContent).toContain("Sprout is taking a moment");

    let arrive: (response: Response) => void = () => undefined;
    answerState = () => new Promise((resolve) => { arrive = resolve; });
    await act(async () => window.dispatchEvent(new Event("online")));
    expect(stateRequests).toBe(2);

    answerState = () => Response.json(MOCK_STATE);
    const signedOut = vi.fn();
    window.addEventListener(SIGNED_OUT_EVENT, signedOut, { once: true });
    // One act, so the queued retry and the sign-out reach React in the same render.
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      arrive(Response.json({ detail: "Authentication required" }, { status: 401 }));
      await vi.waitFor(() => expect(signedOut).toHaveBeenCalled());
    });

    const preference = `sprout:${MOCK_STATE.user_id}:journey-view`;
    learnerStorage.setItem(preference, "late");
    expect(window.localStorage.getItem(preference)).toBeNull();
    expect(setLearner.mock.calls).toEqual([[null]]);
    expect(stateRequests).toBe(2);
    expect(container.querySelector('a[href="/_commons/login"]')).toBeTruthy();
    await act(async () => root.unmount());
    setLearner.mockRestore();
  });

  test("a Fridge retry that fires as the learner signs out keeps nothing", async () => {
    const healthy = globalThis.fetch;
    let libraryRequests = 0;
    let items: unknown = null;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith("/_commons/fridge/library")) return healthy(input, init);
      libraryRequests += 1;
      return items ? Response.json({ items }) : Response.json({}, { status: 403 });
    }));
    const root = createRoot(container);
    await act(async () => root.render(<SproutApp />));
    expect(libraryRequests).toBe(1);

    items = [{
      library_id: "canto-101", label: "canto-101", kind: "media", entry: "", app: "sprout", member_count: 1, bytes: 1,
      published_at: "2026-12-20T00:00:00Z",
    }];
    await act(async () => {
      window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
      window.dispatchEvent(new Event("online"));
    });
    expect(keptLibraries(MOCK_STATE.user_id)).toBeNull();
    expect(libraryRequests).toBe(1);
    await act(async () => root.unmount());
  });

  test("renders Sprout Course Library, winding SVG roadmap, thumbnails, PDFs, DO progress sync, and Fridge video player from sprout-catalog", async () => {
    const catalogBase = "https://api.cozycommons.dev/fridge/c/v2_cat_tok/";
    const videoBase = "https://api.cozycommons.dev/fridge/c/v2_vid_tok/";
    const extraBase = "https://api.cozycommons.dev/fridge/c/v2_extra_tok/";
    const pdfBase = "https://api.cozycommons.dev/fridge/c/v2_pdf_tok/";
    const warmed: Array<{ lib: string; paths: string[] }> = [];
    let firstPartState = "queued";
    const progressCalls: Array<{ lesson_id: string; course_id: string; completed: boolean }> = [];

    const mockCatalog = {
      version: 2,
      courses: [
        {
          id: "course-foundations",
          rank: 0,
          title: "Sample Course - Foundations",
          fridgeLabel: "sprout-canto-mando-foundations",
          pdfLabel: "sprout-pdfs",
          lessons: [
            {
              id: "l-1",
              title: "The Best Decision of Your Life",
              order: 1,
              week: 0,
              sourceModule: "Chapter 1: First Words",
              available: true,
              videos: [
                {
                  id: "v-1",
                  mediaId: "aaaa1111",
                  title: "The Best Decision of Your Life",
                  seconds: 240,
                  bytes: 47_000_000,
                  fridgePath: "videos/aaaa1111.mp4",
                  thumbPath: "thumbs/aaaa1111.jpg",
                },
                {
                  id: "v-2",
                  mediaId: "bbbb2222",
                  title: "The Best Decision of Your Life",
                  seconds: 95,
                  bytes: 9_000_000,
                  fridgePath: "videos/bbbb2222.mp4",
                  fridgeLabel: "sprout-extra-videos",
                  thumbPath: "thumbs/bbbb2222.jpg",
                },
              ],
              pdfs: [
                {
                  id: "pdf-1",
                  title: "Week 1 Guide",
                  kind: "guide",
                  pages: 9,
                  bytes: 2_100_000,
                  fridgePath: "pdfs/pdf-1.pdf",
                },
              ],
            },
            {
              id: "l-2",
              title: "Four Tones Overview",
              notes: ["Tone one stays high: 媽媽喝湯，貓也喝湯。", "  "],
              order: 2,
              week: 1,
              sourceModule: "Chapter 2: Tones",
              available: true,
              videos: [],
              pdfs: [],
            },
            {
              id: "l-3",
              title: "Initials & Finals",
              notes: ["爸爸怕胖，媽媽很忙。"],
              order: 3,
              week: 1,
              sourceModule: "Chapter 3: Initials",
              available: true,
              videos: [],
              pdfs: [],
            },
          ],
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/api/sprout/health")) {
          return Response.json({ status: "ok", app: "sprout", user_id: "u-studio", role: "owner" });
        }
        if (url.endsWith("/api/sprout/state")) return Response.json({ ...MOCK_STATE, user_id: "u-studio", prefs: { ...MOCK_STATE.prefs, primary_lane: "mandarin" }, completed_lessons: [] });
        if (url.endsWith("/api/sprout/phrase-packs")) return Response.json(MOCK_PACKS);
        if (url.endsWith("/api/sprout/open-bank")) return Response.json(MOCK_BANK);
        if (url.endsWith("/api/release/live")) return new Response("Not Found", { status: 404 });
        if (url.endsWith("/api/sprout/course-progress")) {
          const body = JSON.parse(String(init?.body || "{}")) as {
            lesson_id: string;
            course_id: string;
            completed: boolean;
          };
          progressCalls.push(body);
          return Response.json({
            ...body,
            completed_lessons: body.completed ? [body.lesson_id] : [],
          });
        }
        if (url.endsWith("/_commons/fridge/library")) {
          return Response.json({
            items: [
              {
                library_id: "lib-catalog",
                label: "sprout-catalog",
                kind: "media",
                entry: "",
                app: "sprout",
                member_count: 261,
                bytes: 3_000_000,
                published_at: "2026-12-17T00:00:00Z",
              },
              {
                library_id: "lib-foundations",
                label: "sprout-canto-mando-foundations",
                kind: "media",
                entry: "",
                app: "sprout",
                member_count: 132,
                bytes: 3_500_000_000,
                published_at: "2026-12-17T00:05:00Z",
              },
              {
                library_id: "lib-extra",
                label: "sprout-extra-videos",
                kind: "media",
                entry: "",
                app: "sprout",
                member_count: 132,
                bytes: 3_500_000_000,
                published_at: "2026-12-17T00:05:00Z",
              },
              {
                library_id: "lib-pdfs",
                label: "sprout-pdfs",
                kind: "media",
                entry: "",
                app: "sprout",
                member_count: 52,
                bytes: 56_000_000,
                published_at: "2026-12-17T00:10:00Z",
              },
            ],
          });
        }
        if (url.endsWith("/_commons/fridge/library/lib-catalog/ticket")) {
          return Response.json({ base_url: catalogBase, expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url === `${catalogBase}catalog.json`) {
          return Response.json(mockCatalog);
        }
        if (url.endsWith("/_commons/fridge/library/lib-foundations/ticket")) {
          return Response.json({ base_url: videoBase, expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url.endsWith("/_commons/fridge/library/lib-foundations/members")) {
          return Response.json({
            members: [
              {
                path: "videos/aaaa1111.mp4",
                size: 47_000_000,
                content_type: "video/mp4",
                state: firstPartState,
                bytes_ready: 47_000_000,
                pinned: false,
              },
            ],
            next: null,
          });
        }
        if (url.endsWith("/_commons/fridge/library/lib-extra/ticket")) {
          return Response.json({ base_url: extraBase, expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url.endsWith("/_commons/fridge/library/lib-extra/members")) {
          return Response.json({
            members: [
              {
                path: "videos/bbbb2222.mp4",
                size: 47_000_000,
                content_type: "video/mp4",
                state: "hot",
                bytes_ready: 47_000_000,
                pinned: false,
              },
            ],
            next: null,
          });
        }
        if (url.endsWith("/_commons/fridge/library/lib-pdfs/ticket")) {
          return Response.json({ base_url: pdfBase, expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url.endsWith("/_commons/fridge/library/lib-pdfs/members")) {
          return Response.json({
            members: [
              {
                path: "pdfs/pdf-1.pdf",
                size: 2_100_000,
                content_type: "application/pdf",
                state: "hot",
                bytes_ready: 2_100_000,
                pinned: false,
              },
            ],
            next: null,
          });
        }
        if (url.includes("/_commons/fridge/library/") && url.endsWith("/warm")) {
          const lib = url.split("/").slice(-2, -1)[0];
          const body = JSON.parse(String(init?.body || "{}")) as { paths: string[] };
          warmed.push({ lib, paths: body.paths });
          return Response.json({ items: body.paths.map((p) => ({ path: p, state: "queued" })) });
        }
        return Response.json({ ok: true });
      }),
    );

    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const root = createRoot(container);
    await act(async () => {
      root.render(<SproutApp />);
    });
    const expected = [
      { lib: "lib-catalog", paths: ["catalog.json"] },
      { lib: "lib-catalog", paths: ["thumbs/aaaa1111.jpg"] },
      { lib: "lib-foundations", paths: ["videos/aaaa1111.mp4"] },
      { lib: "lib-extra", paths: ["videos/bbbb2222.mp4"] },
      { lib: "lib-pdfs", paths: ["pdfs/pdf-1.pdf"] },
    ];
    expect(warmed).toHaveLength(expected.length);
    expect(warmed).toEqual(expect.arrayContaining(expected));

    await openTab("Courses");

    const clickLink = async (selector: string) => {
      const link = container.querySelector(selector) as HTMLAnchorElement | null;
      expect(link).toBeTruthy();
      await act(async () => {
        link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
    };

    expect(container.querySelector('[data-testid="sprout-original-courses"]')).toBeTruthy();
    expect(container.textContent).toContain("Mandarin");
    expect(container.textContent).toContain("Sample Course - Foundations");
    expect(container.textContent).not.toContain("More of your courses");

    await clickLink('a.desk-library-card[href="#/roadmap/course-foundations"]');
    expect(container.querySelector('[data-testid="sprout-original-roadmap"]')).toBeTruthy();
    expect(container.textContent).toContain("COURSE ROADMAP");
    expect(container.textContent).toContain("Chapter 1: First Words");
    expect(container.textContent).toContain("WEEK");
    expect(container.textContent).toContain("CONTINUE");
    expect(container.querySelector(".desk-road-row")).toBeTruthy();

    await clickLink('a.desk-stop[href="#/roadmap/course-foundations/0"]');
    expect(container.querySelector(".desk-module-list")).toBeTruthy();
    expect(container.textContent).toContain("Drill this stop in Speak");

    const warmedBeforeClick = warmed.length;
    await clickLink('a.desk-part-card[href="#/lesson/l-1"]');
    expect(container.querySelector('[data-testid="sprout-lesson-view"]')).toBeTruthy();
    const studioVideo = () => container.querySelector('[data-testid="sprout-studio-video"]');
    expect(studioVideo()?.getAttribute("src")).toBe(`${videoBase}videos/aaaa1111.mp4`);
    expect(studioVideo()?.getAttribute("preload")).toBe("auto");
    expect(warmed.length).toBe(warmedBeforeClick);
    expect(container.textContent).toContain("Fetching video…");

    vi.useFakeTimers();
    await act(async () => {
      studioVideo()?.dispatchEvent(new Event("error"));
    });
    expect(studioVideo()).toBeNull();
    expect(container.textContent).toContain("Getting this video out of the Fridge");
    firstPartState = "filling";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3600);
    });
    vi.useRealTimers();
    expect(studioVideo()?.getAttribute("src")).toBe(`${videoBase}videos/aaaa1111.mp4`);
    await act(async () => {
      studioVideo()?.dispatchEvent(new Event("loadedmetadata"));
    });
    expect(container.textContent).not.toContain("Fetching video…");

    const secondPart = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Part 2 · 1:35"),
    );
    expect(secondPart?.getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      secondPart?.click();
    });
    expect(secondPart?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[data-testid="sprout-studio-video"]')?.getAttribute("src")).toBe(
      `${extraBase}videos/bbbb2222.mp4`,
    );

    const pdfBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Week 1 Guide"),
    );
    expect(pdfBtn).toBeTruthy();
    await act(async () => {
      pdfBtn?.click();
    });
    const pdfFrame = container.querySelector('[data-testid="sprout-studio-pdf"]') as HTMLIFrameElement | null;
    expect(pdfFrame?.getAttribute("src")).toBe(`${pdfBase}pdfs/pdf-1.pdf`);

    const doneBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Mark done",
    );
    expect(doneBtn).toBeTruthy();
    await act(async () => {
      doneBtn?.click();
    });
    expect(progressCalls).toEqual([{ lesson_id: "l-1", course_id: "course-foundations", completed: true }]);

    await openTab("Home");
    expect(container.querySelector("#rl-course")?.textContent).toContain("Keep going: Foundations");
    expect(container.textContent).toContain("1 of 3 lessons");
    expect(container.querySelector(".rl-card strong")?.textContent).toBe("Four Tones Overview");
    await act(async () => container.querySelector<HTMLElement>(".rl-card")?.click());
    expect(container.querySelector('[data-testid="sprout-lesson-notes"]')?.textContent).toBe(
      "NOTESTone one stays high: 媽媽喝湯，貓也喝湯。",
    );
    expect(container.querySelector('[data-testid="sprout-studio-video"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  test("courses keep only lessons that teach the language", () => {
    const video = { id: "v", mediaId: "m", title: "v", seconds: 60, bytes: 1, fridgePath: "videos/m.mp4", thumbPath: "" };
    const pdf = { id: "p", title: "Word list", bytes: 1, fridgePath: "pdfs/p.pdf" };
    const lesson = (title: string, extra: Partial<CatalogLesson> = {}): CatalogLesson => ({ id: title, title, order: 0, videos: [], ...extra });
    const kept = (...lessons: CatalogLesson[]) =>
      courseModels(
        { version: 1, courses: [{ id: "c", rank: 0, title: "Sample", fridgeLabel: "sprout-sample", lessons }] },
        new Set(), new Map(),
      )[0].stops.flatMap((stop) => stop.lessons.map(({ title }) => title));

    expect(kept(
      lesson("Pep talk", { sourceModule: "Chapter 1: Mindset", videos: [video] }),
      lesson("Phone keyboard", { sourceModule: "Chapter 2: Tools", videos: [video] }),
      lesson("How to Practice Speaking", { videos: [video] }),
      lesson("Congrats on finishing!", { videos: [video] }),
      lesson("Challenge 1"),
      lesson("Rate this course", { notes: ["Tell your friends. 加油"] }),
    )).toEqual([]);
    const real = [
      lesson("How to Use This and That", { videos: [video] }),
      lesson("Lesson 1 Vocabulary List", { pdfs: [pdf] }),
      lesson("Sentence cards", { notes: ["我想飲水。", "我想食飯。"] }),
    ];
    expect(kept(...real)).toEqual(real.map(({ title }) => title));
  });

  test("original course model matches Sprout SCENE grouping, packed layout, and snaking roadRows", () => {
    const kickstarter = {
      id: "ks",
      rank: 3,
      title: "Sample Cantonese Kickstarter",
      fridgeLabel: "sprout-cantonese-kickstarter",
      lessons: [
        { id: "k0", title: "0.0 Intro to Jyutping", order: 0, available: true, videos: [] },
        { id: "k1a", title: "Ordering Dim Sum (Breakdown)", order: 1, available: true, videos: [] },
        { id: "k1b", title: "Ordering Dim Sum (Listening)", order: 2, available: true, videos: [] },
        { id: "k1c", title: "Ordering Dim Sum (Vocal Hacks)", order: 3, available: true, videos: [] },
        { id: "k1d", title: "1.1 Core Phrases", order: 4, available: true, videos: [] },
        { id: "k2a", title: "2.1 Taking the MTR", order: 5, available: false, videos: [] },
      ],
    };

    const structured = structure(asCourse(kickstarter));
    expect(structured.groups.map((g) => g.label)).toEqual(["Start", "Chapter 1", "Chapter 2"]);
    // All 3 (Breakdown)/(Listening)/(Vocal Hacks) lessons merge into one scene stop before Chapter 1
    expect(structured.groups[1]?.stops.map((s) => s.title)).toEqual([
      "Ordering Dim Sum",
      "Chapter 1: Core Phrases",
    ]);
    expect(structured.groups[1]?.stops[0]?.lessons).toHaveLength(3);

    const model = courseModel(asCourse(kickstarter), { done: new Set(["k0"]), touchedAt: new Map() });
    expect(model.stops[0]?.state).toBe("done");
    expect(model.stops[1]?.state).toBe("current");
    expect(model.stops[3]?.state).toBe("unavailable");

    // Lesson-numbered courses pack 3-up at >=1000px and 2-up at >=640px
    expect(roadLayout(model, 1100)).toEqual({ packed: true, per: 3, cols: 3 });
    expect(roadLayout(model, 860)).toEqual({ packed: true, per: 2, cols: 4 });

    const road = roadRows(model.stops, 3, false);
    expect(road.rows).toHaveLength(2);
    expect(road.rows[0]?.reverse).toBe(false);
    expect(road.rows[1]?.reverse).toBe(true);
    expect(road.lines).toHaveLength(3);
    expect(road.lines[0]?.done).toBe(true);

    // findCatalogLibrary prefers the newest sprout-catalog* label
    const picked = findCatalogLibrary([
      {
        library_id: "old",
        label: "sprout-catalog",
        kind: "media",
        entry: "",
        app: "sprout",
        member_count: 261,
        bytes: 1000,
        published_at: "2026-12-17T07:00:00Z",
      },
      {
        library_id: "new",
        label: "sprout-catalog-v2",
        kind: "media",
        entry: "",
        app: "sprout",
        member_count: 261,
        bytes: 1000,
        published_at: "2026-12-17T08:00:00Z",
      },
    ]);
    expect(picked?.library_id).toBe("new");
  });

  test("registers WebMCP Fridge tools on document.modelContext and gates warm behind confirmation", async () => {
    const tools = new Map<string, { execute: (input: Record<string, unknown>) => Promise<unknown> }>();
    const doc = document as Document & {
      modelContext?: { registerTool: (tool: { name: string; execute: (input: Record<string, unknown>) => Promise<unknown> }) => Promise<void> };
    };
    doc.modelContext = {
      async registerTool(tool) {
        tools.set(tool.name, tool);
      },
    };
    const libUuid = "10000000-0000-4000-8000-000000000001";
    const warmed: string[][] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/_commons/fridge/library")) {
          return Response.json({
            items: [{ library_id: libUuid, label: "sprout-pdfs", kind: "media", entry: "", app: "sprout", member_count: 52, bytes: 5000, published_at: "2026-12-17T00:00:00Z" }],
          });
        }
        if (url.endsWith(`/_commons/fridge/library/${libUuid}/members`)) {
          return Response.json({ members: [{ path: "pdfs/a.pdf", size: 100, content_type: "application/pdf", state: "cold", bytes_ready: 0, pinned: false }], next: null });
        }
        if (url.endsWith(`/_commons/fridge/library/${libUuid}/warm`)) {
          const body = JSON.parse(String(init?.body || "{}")) as { paths: string[] };
          warmed.push(body.paths);
          return Response.json({ items: body.paths.map((p) => ({ path: p, state: "queued" })) });
        }
        return Response.json({ ok: true });
      }),
    );

    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    const unregister = registerSproutTools();
    try {
      expect(tools.has("sprout_fridge_library")).toBe(true);
      expect(tools.has("sprout_fridge_members")).toBe(true);
      expect(tools.has("sprout_fridge_warm")).toBe(true);

      const libRes = (await tools.get("sprout_fridge_library")?.execute({})) as { items: Array<{ label: string }> };
      expect(libRes.items[0]?.label).toBe("sprout-pdfs");

      const memRes = (await tools.get("sprout_fridge_members")?.execute({ library_id: libUuid })) as {
        members: Array<{ path: string }>;
      };
      expect(memRes.members[0]?.path).toBe("pdfs/a.pdf");

      // Declined confirmation -> no warm call
      const declined = await tools.get("sprout_fridge_warm")?.execute({ library_id: libUuid, paths: ["pdfs/a.pdf"] });
      expect(declined).toEqual({ cancelled: true });
      expect(warmed).toEqual([]);

      // Approved confirmation -> warms path
      await tools.get("sprout_fridge_warm")?.execute({ library_id: libUuid, paths: ["pdfs/a.pdf"] });
      expect(warmed).toEqual([["pdfs/a.pdf"]]);

      // Rejects traversal path
      await expect(
        tools.get("sprout_fridge_warm")?.execute({ library_id: libUuid, paths: ["../secret.txt"] }),
      ).rejects.toThrow("safe relative member paths");
    } finally {
      unregister();
      confirmSpy.mockRestore();
      delete doc.modelContext;
    }
  });
});
