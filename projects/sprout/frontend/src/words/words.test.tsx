import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import type { KnownWord, SavedWord } from "../../../src/contracts/words.ts";
import type { EarCard, FridgeLibraryItem } from "../api";
import { clearFridgeDataCache } from "../fridgeData";
import { clearPublished } from "../graph/feed";
import { dueSession, studyItem } from "./session";
import { WordsView } from "./WordsView";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const card: EarCard = {
  id: "card-1", source_kind: "watch", source_id: "cantonese:埋單:maai4 daan1", pack_id: "",
  canto_trad: "埋單", canto_jyutping: "maai4 daan1", mando_trad: "", mando_pinyin: "", english: "pay the bill",
  bridge_note: "", stability: 1, difficulty: 5, reps: 0, lapses: 0, due_at: 0, last_reviewed_at: null, created_at: "",
};
const saved = {
  card_id: "card-1", lane: "cantonese", word: "埋單", reading: "maai4 daan1", clip_id: "market-1", line_id: "l1",
  word_id: "w2", line_text: "唔該埋單", line_english: "Bill, please",
  clip_audio_ref: { label: "sprout-watch-feed", path: "clips/market-1/line-l1.m4a" },
  memory_trick: "", created_at: "2026-12-20T00:00:00Z",
};
const feed: FridgeLibraryItem = {
  library_id: "feed-lib", label: "sprout-watch-feed", kind: "media", entry: "", app: "sprout",
  member_count: 1, bytes: 1, published_at: "2026-12-20T00:00:00Z",
};

describe("Words study session", () => {
  let container: HTMLDivElement;
  let root: Root;
  let played: string[];
  let reviews: unknown[];
  const speak = vi.fn();

  beforeEach(() => {
    window.localStorage.clear();
    clearFridgeDataCache();
    clearPublished();
    played = [];
    reviews = [];
    speak.mockClear();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    vi.stubGlobal("Audio", class {
      src = "";
      pause() {}
      play() {
        played.push(this.src);
        return Promise.resolve();
      }
    });
    vi.stubGlobal("speechSynthesis", { speak, cancel: () => {}, getVoices: () => [] });
    vi.stubGlobal("SpeechSynthesisUtterance", class {});
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sprout/words") return Response.json({ words: [saved], known: [], lines: [] });
      if (url === "/api/sprout/words/review") {
        reviews.push(JSON.parse(String(init?.body)));
        return Response.json({ card: { ...card, reps: 1, due_at: Date.now() + 86_400_000, last_reviewed_at: "2026-12-25T00:00:00Z" }, interval_days: 1 });
      }
      if (url.endsWith("/ticket")) return Response.json({ base_url: "https://files.example/c/", expires_at: "2099-01-01T00:00:00Z" });
      return new Response("Not Found", { status: 404 });
    }));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const onShadow = vi.fn();

  const click = (name: string) =>
    act(async () => {
      const button = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(name));
      expect(button, name).toBeTruthy();
      button?.click();
    });

  const render = () =>
    act(async () =>
      root.render(
        <WordsView
          lane="cantonese" userId="u" prefs={defaultUserPrefs} bridgeVisible cards={[card]} cardsStatus="complete" onRetryCards={() => {}} feedLibrary={feed}
          onPrefsChange={async () => {}} onOpenClip={() => {}} onOpenCourseLesson={() => {}} onShadow={onShadow}
          onStateChanged={async () => {}} onDeleteCard={async () => {}}
          onCreateCard={async () => {}} onOpenPractice={() => {}} onOpenOnboarding={() => {}}
        />,
      ),
    );

  test("replays the clip's own audio and never the device voice", async () => {
    await render();
    expect(container.textContent).toContain("1 new word to study");
    await click("Study");
    await click("埋單");
    expect(played).toEqual(["https://files.example/c/clips/market-1/line-l1.m4a"]);
    expect(speak).not.toHaveBeenCalled();
    expect(container.querySelector("mark")?.textContent).toBe("埋單");
  });

  test("a finished word is not offered again while the page refreshes", async () => {
    await render();
    await click("Study");
    await click("埋單");
    await click("Got it");
    await act(async () => container.querySelector<HTMLElement>('[aria-label="End study session"]')?.click());
    expect(container.textContent).toContain("You're all caught up");
  });

  test("a word tapped as Known is not due", () => {
    const item = studyItem(card, saved as SavedWord, "cantonese");
    const known = (source: KnownWord["source"]): KnownWord[] => [
      { lane: "cantonese", word: "埋單", reading: "maai4 daan1", source, known_at: "2026-12-20T00:00:00Z" },
    ];
    expect(dueSession([item], known("tap"), 1)).toEqual([]);
    expect(dueSession([item], known("review"), 1)).toEqual([item]);
  });

  test("a card shows the learner's language, then any it has, and names the other side", () => {
    const pair = { ...card, mando_trad: "結帳", mando_pinyin: "jié zhàng" };
    expect(studyItem(pair, null, "mandarin")).toMatchObject({ lane: "mandarin", text: "結帳", bridge: "埋單 (maai4 daan1)", bridgeName: "HK Cantonese" });
    expect(studyItem(pair, null, "cantonese")).toMatchObject({ lane: "cantonese", text: "埋單", bridge: "結帳 (jié zhàng)", bridgeName: "Taiwan Mandarin" });
    expect(studyItem(card, null, "mandarin")).toMatchObject({ lane: "cantonese", text: "埋單", bridge: "", bridgeName: "" });
    const spanish = { ...card, canto_trad: "", canto_jyutping: "", texts: { spanish: { text: "la cuenta", reading: "", notes: "", audio_ref: null } } };
    expect(studyItem(spanish, null, "cantonese")).toMatchObject({ lane: "spanish", text: "la cuenta", bridge: "" });
  });

  test("say it tests recall before the flip and counts as speaking only once it passes", async () => {
    await render();
    await click("Study");
    await click("Say it");
    const request = onShadow.mock.lastCall![0];
    expect(request).toMatchObject({ text: "埋單", recall: true, nodeIds: ["word:cantonese:埋單:maai4 daan1"] });
    await act(async () => request.onResult({}, false));
    await click("埋單");
    await click("Again");
    expect(reviews.at(-1)).toMatchObject({ mode: "flip" });
    await click("埋單");
    await act(async () => [...container.querySelectorAll<HTMLElement>('[data-grade="say"]')][0].click());
    expect(onShadow.mock.lastCall![0].recall).toBe(false);
    await act(async () => onShadow.mock.lastCall![0].onResult({}, true));
    await click("Got it");
    expect(reviews.at(-1)).toMatchObject({ mode: "speak" });
  });

  test("a hint is sent with the grade and a miss comes round once more", async () => {
    await render();
    await click("Study");
    await click("Show Jyutping");
    expect(container.textContent).toContain("Jyutping counts as a hint: this one comes back sooner");
    await click("埋單");
    await click("Again");
    expect(container.textContent).toContain("One more look. Tap to flip");
    await click("埋單");
    await click("Got it");
    expect(reviews).toEqual([
      { card_id: "card-1", rating: 1, hint: true, mode: "flip" },
      { card_id: "card-1", rating: 3, hint: false, mode: "flip" },
    ]);
    expect(container.textContent).toContain("Nice work");
  });
});
