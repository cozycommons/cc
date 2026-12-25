import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultDisplayOpts } from "../../../src/contracts/defaults.ts";
import { cantoneseReading } from "../../../src/contracts/watch.ts";
import { Surface } from "../theme/Surface";
import { CharacterBreakdown } from "./CharacterBreakdown";
import { characterData, lookupChar } from "./data";
import { clearCharacterDataCache, loadCharacterData, parseTone, peekCharacterData, relatedWordsForChar } from "./lookup";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const REQUIRED_CHARS = ["原", "來", "其", "實", "埋", "單", "差", "唔", "多", "難", "怪", "結", "帳", "微", "糖"] as const;

describe("character dataset", () => {
  test("covers all core glue-word and everyday target characters with radicals, hints, and dual readings", () => {
    expect(characterData.size).toBeGreaterThanOrEqual(80);
    expect(characterData.size).toBeLessThanOrEqual(200);

    for (const ch of REQUIRED_CHARS) {
      const entry = lookupChar(ch);
      expect(entry, `missing entry for ${ch}`).toBeDefined();
      expect(entry!.radical.length).toBeGreaterThan(0);
      expect(entry!.radicalMeaning.length).toBeGreaterThan(0);
      expect(entry!.hint.length).toBeGreaterThan(10);
      expect(entry!.canto.reading).toMatch(cantoneseReading);
      expect(entry!.canto.tone).toBeGreaterThanOrEqual(1);
      expect(entry!.canto.tone).toBeLessThanOrEqual(6);
      expect(entry!.mando.reading.length).toBeGreaterThan(0);
      expect(entry!.mando.tone).toBeGreaterThanOrEqual(1);
      expect(entry!.mando.tone).toBeLessThanOrEqual(5);
    }
  });

  test("every entry has valid Cantonese Jyutping and Mandarin Pinyin tone numbers", () => {
    for (const [char, entry] of characterData) {
      expect(entry.char).toBe(char);
      expect(entry.canto.reading, `${char} canto`).toMatch(cantoneseReading);
      expect(entry.canto.tone, `${char} canto tone`).toBe(Number(entry.canto.reading.at(-1)));
      expect(entry.mando.reading, `${char} mando`).not.toMatch(/\d/);
      expect(entry.mando.tone, `${char} mando tone`).toBeGreaterThanOrEqual(1);
      expect(entry.mando.tone, `${char} mando tone`).toBeLessThanOrEqual(5);
    }
  });

  test("parseTone extracts tones cleanly for both lanes", () => {
    expect(parseTone("cantonese", "jyun4")).toBe(4);
    expect(parseTone("cantonese", "sat6")).toBe(6);
    expect(parseTone("mandarin", "yuán")).toBe(2);
    expect(parseTone("mandarin", "wǒ")).toBe(3);
    expect(parseTone("mandarin", "le")).toBe(5);
  });
});

describe("shared-character graph lookup", () => {
  test("finds Learning Graph nodes sharing a character in the active lane and excludes the current word", () => {
    const cantoReal = relatedWordsForChar("實", { lane: "cantonese", excludeWord: "其實" });
    const labels = cantoReal.map((item) => item.label);
    expect(labels).not.toContain("其實");
    expect(labels).toContain("實在");
    expect(labels).toContain("老實");
    expect(cantoReal.every((item) => item.fromGraph && item.nodeId !== null)).toBe(true);

    const cantoCome = relatedWordsForChar("來", { lane: "cantonese", excludeWord: "原來" });
    expect(cantoCome.map((item) => item.label)).toContain("本來");
    expect(cantoCome.map((item) => item.label)).not.toContain("原來");
  });

  test("keeps Watch clip alsoIn words first and merges saved words without duplicates", () => {
    const related = relatedWordsForChar("實", {
      lane: "cantonese",
      excludeWord: "其實",
      extraWords: ["事實", "真實"],
      savedWords: [{ text: "現實", reading: "jin6 sat6", gloss: "reality" }],
    });
    expect(related.slice(0, 2).map((item) => item.label)).toEqual(["事實", "真實"]);
    expect(related.map((item) => item.label)).toContain("實在");
    expect(new Set(related.map((item) => item.label)).size).toBe(related.length);
  });

  test("lazy loader caches character dataset after first load", async () => {
    clearCharacterDataCache();
    expect(peekCharacterData()).toBeNull();
    const loaded = await loadCharacterData();
    expect(loaded.size).toBe(characterData.size);
    expect(peekCharacterData()).toBe(loaded);
  });
});

describe("CharacterBreakdown UI", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearCharacterDataCache();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

  test("renders rich breakdown on dark OLED theater surface and preserves Watch Also in text", async () => {
    await act(async () => {
      root.render(
        <Surface name="theater">
          <CharacterBreakdown
            text="其實"
            lane="cantonese"
            opts={defaultDisplayOpts}
            lexChars={[
              { char: "其", reading: "kei4", gloss: "its; that", alsoIn: [] },
              { char: "實", reading: "sat6", gloss: "solid; real", alsoIn: ["事實", "真實"] },
            ]}
            variant="popover"
          />
        </Surface>,
      );
    });

    // Preserves Watch compatibility immediately on first render.
    expect(container.textContent).toContain("Also in 事實 真實");

    await settle();

    expect(container.textContent).toContain("宀");
    expect(container.textContent).toContain("roof");
    expect(container.textContent).toContain("kei4");
    expect(container.textContent).toContain("qí");
    expect(container.textContent).toContain("sat6");
    expect(container.textContent).toContain("shí");
    expect(container.textContent).toContain("實在");
    const primaryReading = container.querySelector<HTMLElement>(".ch-reading--primary");
    expect(primaryReading?.style.getPropertyValue("--ch-tone")).toBe("var(--tone-cantonese-4, currentColor)");
  });

  test("renders clickable graph chips on warm paper surface and hides readings in hanzi-only mode", async () => {
    const onSelectNode = vi.fn();
    await loadCharacterData();
    await act(async () => {
      root.render(
        <Surface name="paper">
          <CharacterBreakdown
            text="原來"
            lane="mandarin"
            opts={{ ...defaultDisplayOpts, color: "tone" }}
            readingMode="both"
            variant="paper"
            onSelectNode={onSelectNode}
          />
        </Surface>,
      );
    });

    expect(container.textContent).toContain("厂");
    expect(container.textContent).toContain("cliff");
    expect(container.textContent).toContain("yuán");
    expect(container.textContent).toContain("jyun4");
    const chip = [...container.querySelectorAll<HTMLButtonElement>("button.ch-chip--link")].find(
      (btn) => btn.textContent === "本來",
    );
    expect(chip).toBeTruthy();
    await act(async () => chip?.click());
    expect(onSelectNode).toHaveBeenCalledWith("word:mandarin:本來:běn lái");

    await act(async () => {
      root.render(
        <Surface name="paper">
          <CharacterBreakdown
            text="原來"
            lane="mandarin"
            opts={defaultDisplayOpts}
            readingMode="hanzi"
            variant="paper"
          />
        </Surface>,
      );
    });
    expect(container.querySelector(".ch-readings")).toBeNull();
  });
});
