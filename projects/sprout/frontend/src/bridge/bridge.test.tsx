import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultDisplayOpts } from "../../../src/contracts/defaults.ts";
import { coreNode } from "../graph/core";
import { Surface } from "../theme/Surface";
import { DisplaySheet } from "../tone/DisplaySheet";
import { BridgeCard } from "./BridgeCard";
import { lookupBridgeByNode, lookupBridgeByWord, splitBridgeSide } from "./entries";
import {
  clearBridgePrefs,
  getBridgeVisible,
  recordStudiedLane,
  setBridgeVisible,
  studiesBothLanes,
  syncStudiedLanes,
} from "./prefs";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe("HK ↔ TW bridge lookup", () => {
  test.each([
    ["cantonese", "原來", "jyun4 loi4", "原來", "yuán lái", "Same word · T4 → T2", "tone_shift"],
    ["cantonese", "跟住", "gan1 zyu6", "然後", "rán hòu", "False friend! Mandarin 跟著 = physically follow", "false_friend"],
    ["cantonese", "埋單", "maai4 daan1", "結帳", "jié zhàng", "Regional · HK 埋單 ↔ TW 結帳", "regional"],
    ["cantonese", "唔怪之得", "m4 gwaai3 zi1 dak1", "難怪", "nán guài", "Regional · HK 唔怪之得 ↔ TW 難怪", "regional"],
    ["cantonese", "少甜", "siu2 tim4", "微糖", "wéi táng", "Regional · HK 少甜 ≠ TW 微糖 (~30%)", "regional"],
    ["cantonese", "其實", "kei4 sat6", "其實", "qí shí", "Same word · T4 → T2", "tone_shift"],
    ["cantonese", "算啦", "syun3 laa1", "算了", "suàn le", "Particle swap · 啦 → 了", "particle"],
    ["cantonese", "差唔多", "caa1 m4 do1", "差不多", "chà bù duō", "Negator swap · 唔 → 不", "cognate"],
    ["cantonese", "垃圾", "laap6 saap3", "垃圾", "lè sè", "Taiwan reading: 垃圾 = lè sè", "taiwan_reading"],
    ["mandarin", "然後", "rán hòu", "然後", "rán hòu", "False friend! Mandarin 跟著 = physically follow", "false_friend"],
    ["mandarin", "結帳", "jié zhàng", "結帳", "jié zhàng", "Regional · HK 埋單 ↔ TW 結帳", "regional"],
    ["mandarin", "微糖", "wéi táng", "微糖", "wéi táng", "Regional · HK 少甜 ≠ TW 微糖 (~30%)", "regional"],
    ["mandarin", "垃圾", "lè sè", "垃圾", "lè sè", "Taiwan reading: 垃圾 = lè sè", "taiwan_reading"],
  ] as const)(
    "resolves %s %s with badge %s",
    (lane, word, reading, expectedMando, expectedPinyin, expectedBadge, expectedKind) => {
      const entry = lookupBridgeByWord({ lane, word, reading });
      expect(entry).not.toBeNull();
      expect(entry!.mando).toEqual({ text: expectedMando, reading: expectedPinyin });
      expect(entry!.badge).toBe(expectedBadge);
      expect(entry!.kind).toBe(expectedKind);
    },
  );

  test("resolves tone pair and core graph nodes including fallback bridges", () => {
    const pairNode = coreNode("tone_pair:buy-or-sell-tones")!;
    const pairBridge = lookupBridgeByNode(pairNode);
    expect(pairBridge).toMatchObject({
      canto: { text: "買 / 賣", reading: "maai5 / maai6" },
      mando: { text: "買 / 賣", reading: "mǎi / mài" },
      badge: "T5/6 → T3/4",
      kind: "tone_shift",
    });

    const parts = splitBridgeSide("cantonese", pairBridge!.canto);
    expect(parts).toHaveLength(2);
    expect(parts[0].syllables).toEqual([{ char: "買", reading: "maai5", tone: 5 }]);
    expect(parts[1].syllables).toEqual([{ char: "賣", reading: "maai6", tone: 6 }]);

    const fallbackNode = coreNode("word:cantonese:我叫:ngo5 giu3")!;
    const fallback = lookupBridgeByNode(fallbackNode);
    expect(fallback).toMatchObject({
      canto: { text: "我叫", reading: "ngo5 giu3" },
      mando: { text: "我叫", reading: "wǒ jiào" },
      kind: "tone_shift",
    });

    expect(lookupBridgeByWord({ lane: "cantonese", word: "雞蛋仔", reading: "gai1 daan6 zai2" })).toBeNull();
  });
});

describe("bridge preference persistence", () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearBridgePrefs();
  });

  test("defaults OFF for single-lane learners and ON when both lanes are studied", () => {
    expect(getBridgeVisible()).toBe(false);
    recordStudiedLane("cantonese");
    expect(studiesBothLanes()).toBe(false);
    expect(getBridgeVisible()).toBe(false);

    recordStudiedLane("mandarin");
    expect(studiesBothLanes()).toBe(true);
    expect(getBridgeVisible()).toBe(true);
  });

  test("explicit user toggle persists and overrides the dual-lane default", () => {
    syncStudiedLanes(["cantonese", "mandarin"]);
    expect(getBridgeVisible()).toBe(true);

    setBridgeVisible(false);
    expect(getBridgeVisible()).toBe(false);
    expect(window.localStorage.getItem("sprout:bridge:visible")).toBe("false");

    setBridgeVisible(true);
    expect(getBridgeVisible()).toBe(true);
    expect(window.localStorage.getItem("sprout:bridge:visible")).toBe("true");
  });
});

describe("BridgeCard & DisplaySheet integration", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
    window.localStorage.clear();
    clearBridgePrefs();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  test("expands from collapsed preview, renders tone-colored readings, and hides cleanly", async () => {
    const entry = lookupBridgeByWord({ lane: "cantonese", word: "跟住", reading: "gan1 zyu6" })!;
    await act(async () =>
      root.render(
        <Surface name="paper">
          <BridgeCard entry={entry} currentLane="cantonese" opts={defaultDisplayOpts} variant="inspector" />
        </Surface>,
      ),
    );

    expect(container.querySelector('[data-testid="bridge-card-collapsed"]')?.textContent).toContain("然後");
    const expandBtn = container.querySelector<HTMLButtonElement>(".br-collapsed-btn")!;
    await act(async () => expandBtn.click());

    const card = container.querySelector<HTMLElement>('[data-testid="bridge-card"]');
    expect(card).toBeTruthy();
    expect(card?.textContent).toContain("Cantonese (HK)");
    expect(card?.textContent).toContain("Taiwan Mandarin (TW)");
    expect(card?.textContent).toContain("gan1");
    expect(card?.textContent).toContain("rán");
    expect(card?.textContent).toContain("False friend! Mandarin 跟著 = physically follow");
    expect(getBridgeVisible()).toBe(true);

    const readings = [...card!.querySelectorAll<HTMLElement>(".tn-reading")];
    expect(readings.some((el) => el.style.getPropertyValue("--tone").includes("--tone-cantonese-1"))).toBe(true);
    expect(readings.some((el) => el.style.getPropertyValue("--tone").includes("--tone-mandarin-2"))).toBe(true);

    const hideBtn = card!.querySelector<HTMLButtonElement>('[aria-label="Hide HK ↔ TW Bridge"]')!;
    await act(async () => hideBtn.click());
    expect(container.querySelector('[data-testid="bridge-card"]')).toBeNull();
    expect(getBridgeVisible()).toBe(false);
  });

  test("DisplaySheet toggle syncs live with BridgeCard", async () => {
    const entry = lookupBridgeByWord({ lane: "cantonese", word: "少甜", reading: "siu2 tim4" })!;
    await act(async () =>
      root.render(
        <Surface name="theater">
          <BridgeCard entry={entry} currentLane="cantonese" opts={defaultDisplayOpts} variant="popover" />
          <DisplaySheet
            open
            surface="theater"
            lane="cantonese"
            opts={defaultDisplayOpts}
            readingMode="both"
            onOpenChange={vi.fn()}
            onOptsChange={vi.fn()}
            onReadingModeChange={vi.fn()}
          />
        </Surface>,
      ),
    );

    expect(container.querySelector('[data-testid="bridge-card"]')).toBeNull();
    const label = [...document.querySelectorAll("label")].find((el) => el.textContent === "HK ↔ TW Bridge");
    const toggle = document.getElementById(label?.htmlFor ?? "");
    expect(toggle).toBeTruthy();

    await act(async () => toggle?.click());
    const card = container.querySelector('[data-testid="bridge-card"]');
    expect(card?.textContent).toContain("Regional · HK 少甜 ≠ TW 微糖 (~30%)");
    expect(getBridgeVisible()).toBe(true);
  });

  test("renders Taiwan reading and tone-pair slash badges cleanly", async () => {
    setBridgeVisible(true);
    const trash = lookupBridgeByWord({ lane: "cantonese", word: "垃圾", reading: "laap6 saap3" })!;
    const pair = lookupBridgeByNode(coreNode("tone_pair:buy-or-sell-tones")!)!;

    await act(async () =>
      root.render(
        <Surface name="paper">
          <BridgeCard entry={trash} currentLane="cantonese" opts={defaultDisplayOpts} variant="inspector" />
          <BridgeCard entry={pair} currentLane="cantonese" opts={defaultDisplayOpts} variant="inspector" />
        </Surface>,
      ),
    );

    const cards = [...container.querySelectorAll<HTMLElement>('[data-testid="bridge-card"]')];
    expect(cards).toHaveLength(2);
    expect(cards[0].textContent).toContain("Taiwan reading: 垃圾 = lè sè");
    expect(cards[0].textContent).toContain("laap6");
    expect(cards[0].textContent).toContain("lè");
    expect(cards[1].textContent).toContain("T5/6 → T3/4");
    expect(cards[1].textContent).toContain("maai5");
    expect(cards[1].textContent).toContain("mài");
  });
});
