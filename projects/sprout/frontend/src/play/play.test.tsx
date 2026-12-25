import { readFileSync } from "node:fs";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import type { SavedLine, UserPrefs } from "../../../src/contracts/words.ts";
import { Surface } from "../theme/Surface";
import { WordsView } from "../words/WordsView";
import type { ClipAudio } from "../words/audio";
import { SentenceBuilder } from "./SentenceBuilder";
import { buildPlayDeck, shadowRequestFor } from "./sentences";
import { buildTileRound, segmentSentence, validateAssembly } from "./tiles";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const playCss = readFileSync("frontend/src/play/play.css", "utf8");

describe("tile segmentation, shuffling, distractors, and validation", () => {
  test("segments Cantonese and Mandarin sentences into natural word chunks with tones", () => {
    const canto = segmentSentence("cantonese", "凍檸茶少甜，唔該。", "dung3 ning4 caa4 siu2 tim4 m4 goi1");
    expect(canto.map((t) => t.text)).toEqual(["凍檸茶", "少甜", "唔該"]);
    expect(canto[0].syllables).toEqual([
      { char: "凍", reading: "dung3", tone: 3 },
      { char: "檸", reading: "ning4", tone: 4 },
      { char: "茶", reading: "caa4", tone: 4 },
    ]);

    const mando = segmentSentence("mandarin", "珍珠奶茶微糖去冰，謝謝。", "zhēn zhū nǎi chá wéi táng qù bīng xiè xie");
    expect(mando.map((t) => t.text)).toEqual(["珍珠奶茶", "微糖", "去冰", "謝謝"]);
    expect(mando[1].syllables.map((s) => s.tone)).toEqual([2, 2]);
  });

  test("adds 1-2 smart distractors in Normal mode and strictly 0 distractors in Kids mode", () => {
    const normalShort = buildTileRound({
      lane: "cantonese",
      text: "原來你喺度！",
      reading: "jyun4 loi4 nei5 hai2 dou6",
      kidsMode: false,
      seed: "s1",
    });
    const normalDistractors = normalShort.tiles.filter((t) => t.isDistractor);
    expect(normalDistractors.length).toBeGreaterThanOrEqual(1);
    expect(normalDistractors.length).toBeLessThanOrEqual(2);
    for (const d of normalDistractors) {
      expect(normalShort.target.map((t) => t.text)).not.toContain(d.text);
    }

    const normalLong = buildTileRound({
      lane: "mandarin",
      text: "珍珠奶茶微糖去冰，謝謝。",
      reading: "zhēn zhū nǎi chá wéi táng qù bīng xiè xie",
      kidsMode: false,
      seed: "s2",
    });
    expect(normalLong.tiles.filter((t) => t.isDistractor)).toHaveLength(2);

    const kids = buildTileRound({
      lane: "mandarin",
      text: "珍珠奶茶微糖去冰，謝謝。",
      reading: "zhēn zhū nǎi chá wéi táng qù bīng xiè xie",
      kidsMode: true,
      seed: "s2",
    });
    expect(kids.tiles.filter((t) => t.isDistractor)).toHaveLength(0);
    expect(kids.tiles).toHaveLength(kids.target.length);
  });

  test("shuffles deterministically and never starts already solved", () => {
    for (let i = 0; i < 15; i += 1) {
      const round = buildTileRound({
        lane: "cantonese",
        text: "原來你喺度！",
        reading: "jyun4 loi4 nei5 hai2 dou6",
        kidsMode: true,
        seed: `check-${i}`,
      });
      const same = round.target.every((t, idx) => round.tiles[idx]?.text === t.text);
      expect(same).toBe(false);
    }
  });

  test("validates assembly accurately including duplicates and distractors", () => {
    const round = buildTileRound({
      lane: "cantonese",
      text: "唔該，埋單！",
      reading: "m4 goi1 maai4 daan1",
      kidsMode: false,
      seed: "bill",
    });
    const [first, second] = round.target;
    const distractor = round.tiles.find((t) => t.isDistractor)!;

    expect(validateAssembly([first], round.target)).toEqual({
      complete: false,
      correct: false,
      placedCount: 1,
      expectedCount: 2,
    });
    expect(validateAssembly([second, first], round.target)).toEqual({
      complete: true,
      correct: false,
      placedCount: 2,
      expectedCount: 2,
    });
    expect(validateAssembly([first, distractor], round.target)).toEqual({
      complete: true,
      correct: false,
      placedCount: 2,
      expectedCount: 2,
    });
    expect(validateAssembly([first, second], round.target)).toEqual({
      complete: true,
      correct: true,
      placedCount: 2,
      expectedCount: 2,
    });
  });

  test("builds deck with saved sentences first and Journey phrases with Graph nodeIds", () => {
    const savedLine: SavedLine = {
      clip_id: "tea-clip",
      line_id: "l1",
      lane: "cantonese",
      text: "其實我唔係好肚餓。",
      english: "Actually I am not very hungry.",
      clip_audio_ref: { label: "sprout-watch-feed", path: "clips/tea-clip/line-l1.m4a" },
      created_at: "2026-12-24T00:00:00Z",
    };
    const deck = buildPlayDeck({ lane: "cantonese", kidsMode: false, savedLines: [savedLine], limit: 5 });
    expect(deck.length).toBe(5);
    expect(deck[0].source).toBe("saved");
    expect(deck[0].audioRef).toEqual(savedLine.clip_audio_ref);
    expect(deck[0].nodeIds).toContain("pattern:kei4-sat6");

    const journeyItem = deck.find((item) => item.source === "journey")!;
    expect(journeyItem.nodeIds.length).toBeGreaterThan(0);
    const req = shadowRequestFor(journeyItem);
    expect(req).toMatchObject({ lane: "cantonese", text: journeyItem.text, deviceVoice: false });
  });
});

describe("SentenceBuilder interactive flow", () => {
  let container: HTMLDivElement;
  let root: Root;
  let graphEvents: { node_id: string; event: string }[];
  const speak = vi.fn();
  const audioPlay = vi.fn(async () => undefined);
  const audioPrepare = vi.fn(async () => undefined);
  const onShadow = vi.fn();
  const onStateChanged = vi.fn(async () => undefined);
  const onClose = vi.fn();

  const mockAudio: ClipAudio = { prepare: audioPrepare, play: audioPlay };

  beforeEach(() => {
    graphEvents = [];
    speak.mockClear();
    audioPlay.mockClear();
    audioPrepare.mockClear();
    onShadow.mockClear();
    onStateChanged.mockClear();
    onClose.mockClear();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);

    vi.stubGlobal("speechSynthesis", { speak, cancel: () => {}, getVoices: () => [] });
    vi.stubGlobal("SpeechSynthesisUtterance", class {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/sprout/graph/node-event" && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { node_id: string; event: string };
          graphEvents.push(body);
          return Response.json({ node_id: body.node_id, mastery: 1, updated_at: "2026-12-24T00:00:00Z" });
        }
        return Response.json({ words: [], known: [], lines: [] });
      }),
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

  function Harness({ initialPrefs = defaultUserPrefs, savedLines = [] as SavedLine[] }) {
    const [prefs, setPrefs] = useState<UserPrefs>(initialPrefs);
    return (
      <Surface name="paper">
        <SentenceBuilder
          lane="cantonese"
          prefs={prefs}
          savedLines={savedLines}
          audio={mockAudio}
          onPrefsChange={async (patch) => {
            setPrefs((curr) => ({ ...curr, ...patch, display_opts: { ...curr.display_opts, ...patch.display_opts } }));
          }}
          onShadow={onShadow}
          onStateChanged={onStateChanged}
          onClose={onClose}
        />
      </Surface>
    );
  }

  test("assembles a sentence, plays real audio only, cheers, opens ShadowSheet, and credits Learning Graph", async () => {
    const savedLine: SavedLine = {
      clip_id: "cafe-1",
      line_id: "l1",
      lane: "cantonese",
      text: "唔該，埋單！",
      english: "The bill, please!",
      clip_audio_ref: { label: "sprout-watch-feed", path: "clips/cafe-1/line-l1.m4a" },
      created_at: "2026-12-24T00:00:00Z",
    };

    await act(async () => root.render(<Harness savedLines={[savedLine]} />));
    await settle();

    expect(container.textContent).toContain("The bill, please!");
    // Real clip audio button works and never calls robotic speechSynthesis.
    const playBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Play clip"));
    expect(playBtn).toBeTruthy();
    await act(async () => playBtn?.click());
    expect(audioPlay).toHaveBeenCalledWith(savedLine.clip_audio_ref);
    expect(speak).not.toHaveBeenCalled();

    // Bank contains distractors in normal mode.
    expect(container.querySelectorAll('.pl-tile--bank[data-distractor="true"]').length).toBeGreaterThanOrEqual(1);

    // Tap wrong order first -> shows gentle feedback without crediting graph.
    const bankBtn = (chunk: string) =>
      [...container.querySelectorAll<HTMLButtonElement>(".pl-tile--bank")].find(
        (b) => b.getAttribute("aria-label") === `Add ${chunk}`,
      )!;

    await act(async () => bankBtn("埋單").click());
    await act(async () => bankBtn("唔該").click());
    expect(container.querySelector(".pl-tray")?.getAttribute("data-wrong")).toBe("true");
    expect(graphEvents).toHaveLength(0);

    // Tap placed tiles to remove them back to the bank.
    const removeBtn = (chunk: string) =>
      [...container.querySelectorAll<HTMLButtonElement>(".pl-tile--placed")].find(
        (b) => b.getAttribute("aria-label") === `Remove ${chunk}`,
      )!;
    await act(async () => removeBtn("埋單").click());
    await act(async () => removeBtn("唔該").click());
    expect(container.querySelectorAll(".pl-tile--placed")).toHaveLength(0);

    // Now assemble in the right order!
    await act(async () => bankBtn("唔該").click());
    await act(async () => bankBtn("埋單").click());
    await settle();

    // Cheerful critter celebration + Learning Graph credit!
    const celebrate = container.querySelector('[data-testid="sentence-builder-celebrate"]');
    expect(celebrate).toBeTruthy();
    expect(celebrate?.querySelector('.sf-avatar[data-mood="cheer"]')).toBeTruthy();
    expect(graphEvents).toContainEqual({ node_id: "word:cantonese:埋單:maai4 daan1", event: "recognized" });
    expect(onStateChanged).toHaveBeenCalled();

    // Advance to next sentence (Journey phrase with syllables) and verify "Now say it aloud" opens ShadowSheet!
    const nextBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Next"))!;
    await act(async () => nextBtn.click());
    await settle();

    // Journey phrase has no clip audio -> no Play clip button, zero speechSynthesis.
    expect([...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Play clip"))).toBeUndefined();
    expect(speak).not.toHaveBeenCalled();

    // Solve the Journey sentence by reading its expected chunks from non-distractor bank tiles via deck.
    const deck = buildPlayDeck({ lane: "cantonese", kidsMode: false, savedLines: [savedLine], limit: 5 });
    const targetChunks = segmentSentence("cantonese", deck[1].text, deck[1].reading);
    for (const chunk of targetChunks) {
      const btn = [...container.querySelectorAll<HTMLButtonElement>(".pl-tile--bank")].find(
        (b) => b.getAttribute("aria-label") === `Add ${chunk.text}` && !b.disabled,
      )!;
      await act(async () => btn.click());
    }
    await settle();

    const sayBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Now say it aloud"));
    expect(sayBtn).toBeTruthy();
    await act(async () => sayBtn?.click());
    expect(onShadow).toHaveBeenCalledWith(expect.objectContaining({ lane: "cantonese", text: deck[1].text, deviceVoice: false }));
  });

  test("Kids mode has 0 distractors and AA toggle keeps 0px layout shift", async () => {
    await act(async () =>
      root.render(<Harness initialPrefs={{ ...defaultUserPrefs, audience_preset: "kids" }} />),
    );
    await settle();

    expect(container.querySelector('[data-testid="sentence-builder"]')?.getAttribute("data-kids")).toBe("true");
    expect(container.querySelectorAll('.pl-tile--bank[data-distractor="true"]')).toHaveLength(0);

    // Toggle AA reading mode and confirm DOM shape stays identical (0px layout shift).
    const bank = container.querySelector(".pl-bank") as HTMLElement;
    const shape = () => bank.outerHTML.replace(/data-reading="\w+"/g, "");
    const before = shape();
    const aaBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Toggle readings"]')!;
    await act(async () => aaBtn.click());
    expect(bank.querySelector(".tn-text")?.getAttribute("data-reading")).toBe("hanzi");
    expect(shape()).toBe(before);

    // CSS uses visibility: hidden (not display: none) and honors prefers-reduced-motion: reduce.
    expect(playCss).toMatch(/\.pl-tile \.tn-text\[data-reading="hanzi"\] :is\(\.tn-reading, \.tn-mark\) \{\s*visibility: hidden;/);
    expect(playCss).toContain("@media (prefers-reduced-motion: reduce)");
  });

  test("WordsView opens SentenceBuilder from Build sentences button and expands Characters in WordLists", async () => {
    const card = {
      id: "card-1", source_kind: "watch", source_id: "cantonese:埋單:maai4 daan1", pack_id: "",
      canto_trad: "埋單", canto_jyutping: "maai4 daan1", mando_trad: "", mando_pinyin: "", english: "pay the bill",
      bridge_note: "", stability: 1, difficulty: 5, reps: 0, lapses: 0, due_at: 0, last_reviewed_at: null, created_at: "",
    };

    await act(async () =>
      root.render(
        <Surface name="paper">
          <WordsView
            lane="cantonese"
            userId="u1"
            prefs={defaultUserPrefs}
            bridgeVisible
            cards={[card]}
            feedLibrary={null}
            onPrefsChange={async () => {}}
            onOpenClip={() => {}}
            onOpenCourseLesson={() => {}}
            onShadow={onShadow}
            onStateChanged={onStateChanged}
            onDeleteCard={async () => {}}
            onCreateCard={async () => {}}
            onOpenPractice={() => {}}
            onOpenOnboarding={() => {}}
          />
        </Surface>,
      ),
    );
    await settle();

    // Expand character breakdown in Words list.
    const charsBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Characters")!;
    expect(charsBtn).toBeTruthy();
    await act(async () => charsBtn.click());
    await settle();
    expect(container.textContent).toContain("土");
    expect(container.textContent).toContain("maai4");

    // Open Build sentences mini-game from Words hero.
    const buildBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Build sentences"))!;
    expect(buildBtn).toBeTruthy();
    await act(async () => buildBtn.click());
    await act(async () => { await vi.dynamicImportSettled(); });
    await settle();
    expect(container.querySelector('[data-testid="sentence-builder"]')).toBeTruthy();
  });
});
