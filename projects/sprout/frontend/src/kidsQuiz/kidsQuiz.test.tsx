import { readFileSync } from "node:fs";
import { act as reactAct } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import type { FeedManifest } from "../../../src/contracts/watch.ts";
import type { SavedWord } from "../../../src/contracts/words.ts";
import type { EarCard, FridgeLibraryItem } from "../api";
import { clearFridgeDataCache } from "../fridgeData";
import { clearPublished } from "../graph/feed";
import type { ClipAudio } from "../words/audio";
import { studyItem } from "../words/session";
import { WordsView } from "../words/WordsView";
import { KidsQuiz } from "./KidsQuiz";
import { buildQuizRounds, quizGraphNodes } from "./model";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function act(run: () => unknown): Promise<void> {
  await reactAct(async () => { await run(); });
  await reactAct(async () => { await vi.dynamicImportSettled(); });
}

const css = readFileSync("frontend/src/kidsQuiz/kidsQuiz.css", "utf8");

const feedLib: FridgeLibraryItem = {
  library_id: "feed-lib",
  label: "sprout-watch-feed",
  kind: "media",
  entry: "",
  app: "sprout",
  member_count: 10,
  bytes: 1000,
  published_at: "2026-12-20T00:00:00Z",
};

const sampleFeed: FeedManifest = {
  version: 1,
  publishedAt: "2026-12-20T00:00:00Z",
  patterns: [],
  gluePacks: [],
  clips: [
    {
      clipId: "egg-waffle-stand",
      lane: "cantonese",
      title: "Egg waffle stand",
      show: { id: "street", title: "Sample Street" },
      band: 1,
      kidSafe: true,
      durationMs: 6000,
      clipPath: "clips/egg-waffle-stand/clip.json",
      videoPath: "clips/egg-waffle-stand/scene.mp4",
      posterPath: "clips/egg-waffle-stand/poster.jpg",
      patternTags: [],
      interestScore: 90,
    },
    {
      clipId: "late-night-talk",
      lane: "cantonese",
      title: "Late night talk",
      show: { id: "talk", title: "Night Show" },
      band: 3,
      kidSafe: false,
      durationMs: 6000,
      clipPath: "clips/late-night-talk/clip.json",
      videoPath: "clips/late-night-talk/scene.mp4",
      posterPath: "clips/late-night-talk/poster.jpg",
      patternTags: [],
      interestScore: 80,
    },
  ],
};

const waffleCard: EarCard = {
  id: "card-waffle",
  source_kind: "watch",
  source_id: "cantonese:雞蛋仔:gai1 daan6 zai2",
  pack_id: "",
  canto_trad: "雞蛋仔",
  canto_jyutping: "gai1 daan6 zai2",
  mando_trad: "",
  mando_pinyin: "",
  english: "egg waffle",
  bridge_note: "",
  stability: 1,
  difficulty: 5,
  reps: 0,
  lapses: 0,
  due_at: 0,
  last_reviewed_at: null,
  created_at: "",
};

const waffleSaved: SavedWord = {
  card_id: "card-waffle",
  lane: "cantonese",
  word: "雞蛋仔",
  reading: "gai1 daan6 zai2",
  clip_id: "egg-waffle-stand",
  line_id: "l1",
  word_id: "w1",
  line_text: "我好鍾意食雞蛋仔",
  line_english: "I love eating egg waffles",
  clip_audio_ref: { label: "sprout-watch-feed", path: "clips/egg-waffle-stand/line-l1.m4a" },
  memory_trick: "",
  created_at: "2026-12-20T00:00:00Z",
};

const adultCard: EarCard = {
  ...waffleCard,
  id: "card-adult",
  canto_trad: "其實",
  canto_jyutping: "kei4 sat6",
  english: "actually",
};

const adultSaved: SavedWord = {
  ...waffleSaved,
  card_id: "card-adult",
  word: "其實",
  reading: "kei4 sat6",
  clip_id: "late-night-talk",
  clip_audio_ref: { label: "sprout-watch-feed", path: "clips/late-night-talk/line-l1.m4a" },
};

describe("kidsQuiz model", () => {
  test("prioritizes real clip posters and clip audio, and filters non-kidSafe clips for kids", () => {
    const items = [
      studyItem(waffleCard, waffleSaved, "cantonese"),
      studyItem(adultCard, adultSaved, "cantonese"),
    ];

    const kidsRounds = buildQuizRounds({
      lane: "cantonese",
      items,
      feed: sampleFeed,
      feedLabel: feedLib.label,
      kidsOnly: true,
      choiceCount: 2,
      companion: "bunny",
    });

    expect(kidsRounds.length).toBeGreaterThanOrEqual(4);
    expect(kidsRounds[0].target.text).toBe("雞蛋仔");
    expect(kidsRounds[0].media).toEqual({
      kind: "poster",
      ref: { label: "sprout-watch-feed", path: "clips/egg-waffle-stand/poster.jpg" },
      alt: "Egg waffle stand",
      clipId: "egg-waffle-stand",
    });
    expect(kidsRounds[0].audioRef).toEqual(waffleSaved.clip_audio_ref);
    expect(kidsRounds[0].choices).toHaveLength(2);
    expect(kidsRounds[0].choices.some((c) => c.id === kidsRounds[0].target.id)).toBe(true);
    expect(quizGraphNodes(kidsRounds[0])).toEqual([
      "word:cantonese:雞蛋仔:gai1 daan6 zai2",
      "clip:egg-waffle-stand",
    ]);

    expect(kidsRounds.some((r) => r.target.text === "其實")).toBe(false);

    const familyRounds = buildQuizRounds({
      lane: "cantonese",
      items,
      feed: sampleFeed,
      feedLabel: feedLib.label,
      kidsOnly: false,
      choiceCount: 3,
      companion: "red-panda",
    });
    expect(familyRounds.some((r) => r.target.text === "其實")).toBe(true);
    expect(familyRounds[0].choices).toHaveLength(3);
  });

  test.each([
    ["the feed has not loaded", null],
    ["the clip left the feed", { ...sampleFeed, clips: [] }],
  ])("keeps unverified saved clips out of kids mode when %s", (_case, feed) => {
    const rounds = buildQuizRounds({
      lane: "cantonese",
      items: [studyItem(adultCard, adultSaved, "cantonese")],
      feed,
      feedLabel: feedLib.label,
      kidsOnly: true,
      choiceCount: 2,
      companion: "bunny",
    });
    expect(rounds.flatMap((r) => r.choices).some((c) => c.text === "其實")).toBe(false);
    expect(rounds.every((r) => r.audioRef === null)).toBe(true);
  });

  test("only pictures exact words and never offers two cards for one picture", () => {
    const card = (id: string, canto_trad: string, canto_jyutping: string, english: string) =>
      studyItem({ ...waffleCard, id, canto_trad, canto_jyutping, english }, null, "cantonese");
    const rounds = buildQuizRounds({
      lane: "cantonese",
      items: [
        card("everyone", "大家", "daai6 gaa1", "everyone"),
        card("milk-tea", "奶茶", "naai5 caa4", "milk tea"),
        card("red-tea", "紅茶", "hung4 caa4", "black tea"),
      ],
      feed: null,
      feedLabel: null,
      kidsOnly: false,
      choiceCount: 3,
      companion: "bunny",
      limit: 20,
    });
    expect(rounds.some((r) => r.target.text === "大家")).toBe(false);
    const teaRounds = rounds.filter((r) => r.media.kind === "picture" && r.media.pictureId === "tea");
    expect(teaRounds.length).toBeGreaterThanOrEqual(2);
    for (const round of teaRounds) {
      expect(round.choices.filter((c) => c.text.includes("茶"))).toHaveLength(1);
      expect(round.choices).toHaveLength(3);
    }
  });

  test.each(["cantonese", "mandarin"] as const)(
    "falls back to starter SVG pictures in %s when no saved clips exist",
    (lane) => {
      const rounds = buildQuizRounds({
        lane,
        items: [],
        feed: null,
        feedLabel: null,
        kidsOnly: true,
        choiceCount: 2,
        companion: "panda",
      });
      expect(rounds.length).toBe(8);
      for (const round of rounds) {
        expect(round.media.kind).toBe("picture");
        expect(round.audioRef).toBeNull();
        expect(round.choices).toHaveLength(2);
        expect(new Set(round.choices.map((c) => c.text)).size).toBe(2);
        expect(round.target.syllables.length).toBeGreaterThan(0);
        expect(round.target.nodeId).toMatch(/^word:(cantonese|mandarin):/);
      }
    },
  );
});

describe("KidsQuiz UI and WordsView entry", () => {
  let container: HTMLDivElement;
  let root: Root;
  let graphEvents: { node_id: string; event: string }[];
  let audioPlayed: unknown[];
  const speak = vi.fn();

  beforeEach(() => {
    window.localStorage.clear();
    clearFridgeDataCache();
    clearPublished();
    graphEvents = [];
    audioPlayed = [];
    speak.mockClear();
    if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("Audio", class {
      src = "";
      pause() {}
      play() { return Promise.resolve(); }
    });
    vi.stubGlobal("speechSynthesis", { speak, cancel: vi.fn(), getVoices: () => [] });
    vi.stubGlobal("SpeechSynthesisUtterance", class {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/sprout/graph/node-event" && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { node_id: string; event: string };
          graphEvents.push(body);
          return Response.json({ node_id: body.node_id, mastery: 1, updated_at: "2026-12-25T00:00:00Z" });
        }
        if (url === "/api/sprout/words") {
          return Response.json({ words: [waffleSaved], known: [], lines: [] });
        }
        if (url.endsWith("/ticket")) {
          return Response.json({ base_url: "https://files.example/c/", expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url.endsWith("/feed.json")) {
          return Response.json(sampleFeed);
        }
        return new Response("Not Found", { status: 404 });
      }),
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const makeAudio = (): ClipAudio => ({
    prepare: vi.fn(async () => undefined),
    play: vi.fn(async (ref) => {
      audioPlayed.push(ref);
    }),
    stop: vi.fn(),
  });

  test("shows clip poster, plays real clip audio, wiggles gently on wrong tap, cheers + credits graph on right tap", async () => {
    const audio = makeAudio();
    const onCredited = vi.fn();
    const items = [studyItem(waffleCard, waffleSaved, "cantonese")];
    const prefs = {
      ...defaultUserPrefs,
      audience_preset: "kids" as const,
      avatar_id: "bunny" as const,
      reading_mode: "both" as const,
    };

    await act(async () =>
      root.render(
        <KidsQuiz
          lane="cantonese"
          prefs={prefs}
          items={items}
          feed={sampleFeed}
          feedLibrary={feedLib}
          audio={audio}
          onClose={vi.fn()}
          onCredited={onCredited}
        />,
      ),
    );

    const img = container.querySelector<HTMLImageElement>("img.kq-poster");
    expect(img?.getAttribute("src")).toBe("https://files.example/c/clips/egg-waffle-stand/poster.jpg");
    expect(audioPlayed).toEqual([waffleSaved.clip_audio_ref]);
    expect(speak).not.toHaveBeenCalled();

    const choices = () => [...container.querySelectorAll<HTMLButtonElement>(".kq-choice")];
    const charsOf = (el: Element) => [...el.querySelectorAll(".tn-char")].map((node) => node.textContent).join("");
    expect(choices()).toHaveLength(2);
    for (const choice of choices()) {
      expect(choice.textContent).not.toContain("egg waffle");
      expect(choice.querySelector(".tn-text")?.getAttribute("data-reading")).toBe("both");
    }

    const wrongChoice = choices().find((btn) => charsOf(btn) !== "雞蛋仔")!;
    const rightChoice = choices().find((btn) => charsOf(btn) === "雞蛋仔")!;

    await act(async () => wrongChoice.click());
    expect(wrongChoice.getAttribute("data-state")).toBe("wiggle");
    expect(container.textContent).toContain("Try again!");
    expect(container.querySelector(".kq-buddy .critter")?.getAttribute("data-mood")).toBe("check");
    expect(graphEvents).toEqual([]);

    await act(async () => rightChoice.click());
    expect(rightChoice.getAttribute("data-state")).toBe("right");
    expect(container.querySelector(".kq-buddy .critter")?.getAttribute("data-mood")).toBe("cheer");
    expect(container.querySelector('[data-testid="kids-quiz-confetti"]')).toBeTruthy();
    expect(container.textContent).toContain("Nice! · egg waffle");
    expect(graphEvents).toEqual([
      { node_id: "word:cantonese:雞蛋仔:gai1 daan6 zai2", event: "recognized" },
      { node_id: "clip:egg-waffle-stand", event: "recognized" },
    ]);
    expect(onCredited).toHaveBeenCalledTimes(1);

    const listenBtn = container.querySelector<HTMLButtonElement>('[aria-label="Listen to clip"]');
    expect(listenBtn).toBeTruthy();
    await act(async () => listenBtn?.click());
    expect(audioPlayed).toHaveLength(2);
    expect(speak).not.toHaveBeenCalled();
  });

  test("does not replay the clip when Words refreshes, and stops it on close", async () => {
    const audio = makeAudio();
    const render = () => act(() => root.render(
      <KidsQuiz
        lane="cantonese"
        prefs={{ ...defaultUserPrefs, audience_preset: "kids" }}
        items={[studyItem(waffleCard, structuredClone(waffleSaved), "cantonese")]}
        feed={sampleFeed}
        feedLibrary={feedLib}
        audio={{ ...audio }}
        onClose={() => undefined}
      />,
    ));
    await render();
    await render();
    expect(audioPlayed).toHaveLength(1);
    expect(audio.stop).not.toHaveBeenCalled();
    await act(() => root.render(null));
    expect(audio.stop).toHaveBeenCalledTimes(1);
  });

  test("respects AA reading mode (hanzi / reading) and reduced-motion disables confetti", async () => {
    const audio = makeAudio();
    await act(async () =>
      root.render(
        <KidsQuiz
          lane="mandarin"
          prefs={{ ...defaultUserPrefs, audience_preset: "adult", reading_mode: "hanzi" }}
          items={[]}
          feed={null}
          feedLibrary={null}
          audio={audio}
          onClose={vi.fn()}
        />,
      ),
    );

    const choices = [...container.querySelectorAll<HTMLButtonElement>(".kq-choice")];
    expect(choices).toHaveLength(3);
    expect(choices[0].querySelector(".tn-text")?.getAttribute("data-reading")).toBe("hanzi");
    expect(container.querySelector("svg.kd-picture")).toBeTruthy();
    expect(container.textContent).toContain("Read it aloud together");
    expect(speak).not.toHaveBeenCalled();

    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.kq-confetti\s*\{\s*display:\s*none;/);
  });

  test("supports switching 2 cards / 3 cards and completing all rounds to celebration screen", async () => {
    const audio = makeAudio();
    await act(async () =>
      root.render(
        <KidsQuiz
          lane="cantonese"
          prefs={{ ...defaultUserPrefs, audience_preset: "kids", avatar_id: "panda" }}
          items={[]}
          feed={null}
          feedLibrary={null}
          audio={audio}
          onClose={vi.fn()}
        />,
      ),
    );

    expect(container.querySelectorAll(".kq-choice")).toHaveLength(2);
    const threeCards = [...container.querySelectorAll<HTMLElement>('[role="radio"]')].find((el) =>
      el.textContent?.includes("3 cards"),
    );
    await act(async () => threeCards?.click());
    expect(container.querySelectorAll(".kq-choice")).toHaveLength(3);

    const rounds = buildQuizRounds({
      lane: "cantonese",
      items: [],
      feed: null,
      feedLabel: null,
      kidsOnly: true,
      choiceCount: 3,
      companion: "panda",
      seed: "run-1",
    });

    const charsOf = (el: Element) => [...el.querySelectorAll(".tn-char")].map((node) => node.textContent).join("");
    for (const round of rounds) {
      const targetBtn = [...container.querySelectorAll<HTMLButtonElement>(".kq-choice")].find(
        (btn) => charsOf(btn) === round.target.text,
      );
      expect(targetBtn, round.target.text).toBeTruthy();
      await act(async () => targetBtn?.click());
      const nextBtn = container.querySelector<HTMLButtonElement>(".kq-next");
      await act(async () => nextBtn?.click());
    }

    expect(container.textContent).toContain("You did it!");
    expect(container.textContent).toContain("8 first-try stars");
    expect(container.querySelector(".kq-buddy--big .critter")?.getAttribute("data-mood")).toBe("cheer");

    const playAgain = [...container.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("Play again"),
    );
    await act(async () => playAgain?.click());
    expect(container.textContent).toContain("1 / 8");
  });

  test("WordsView highlights Picture quiz for kids and lazily opens KidsQuiz for everyone", async () => {
    const renderWords = (audience: "kids" | "adult") =>
      act(async () =>
        root.render(
          <WordsView
            lane="cantonese"
            userId="u-kid"
            prefs={{ ...defaultUserPrefs, audience_preset: audience, avatar_id: "red-panda" }}
            bridgeVisible
            cards={[waffleCard]}
            feedLibrary={feedLib}
            onPrefsChange={async () => {}}
            onOpenClip={() => {}}
            onOpenCourseLesson={() => {}}
            onShadow={() => {}}
            onStateChanged={async () => {}}
            onDeleteCard={async () => {}}
            onCreateCard={async () => {}}
            onOpenPractice={() => {}}
            onOpenOnboarding={() => {}}
          />,
        ),
      );

    await renderWords("kids");
    const featured = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Picture quiz"));
    expect(featured?.getAttribute("data-featured")).toBe("true");

    await renderWords("adult");
    const optional = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Picture quiz"));
    expect(optional?.getAttribute("data-featured")).toBe("false");

    await act(async () => optional?.click());
    expect(container.querySelector("section.kq")).toBeTruthy();
    expect(container.querySelectorAll(".kq-choice")).toHaveLength(3);

    const closeBtn = container.querySelector<HTMLButtonElement>('[aria-label="Close picture quiz"]');
    await act(async () => closeBtn?.click());
    expect(container.querySelector("section.kq")).toBeNull();
  });
});
