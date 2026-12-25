import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import type { LaneType } from "../../../src/contracts/watch.ts";
import type { ShellProps } from "../shell";
import { orderRounds, pictureRounds, toneRounds } from "./data";
import { PlayCorner } from "./PlayCorner";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function shellProps(lane: LaneType): ShellProps {
  return {
    lane,
    userId: "user-kid",
    prefs: { ...defaultUserPrefs, audience_preset: "kids", avatar_id: "bunny" },
    onPrefsChange: vi.fn(async () => {}),
    onOpenClip: vi.fn(),
    onOpenCourseLesson: vi.fn(),
    onShadow: vi.fn(),
    onStateChanged: vi.fn(async () => {}),
  };
}

describe("kids data", () => {
  for (const lane of ["cantonese", "mandarin"] as const) {
    test(`${lane} builds valid picture, tone and order rounds from repo data`, () => {
      const pics = pictureRounds(lane);
      expect(pics.length).toBeGreaterThanOrEqual(8);
      for (const round of pics) {
        expect(round.choices).toHaveLength(3);
        expect(new Set(round.choices.map((c) => c.id)).size).toBe(3);
        expect(round.choices.some((c) => c.id === round.target.id)).toBe(true);
        expect(round.target.syllables.length).toBeGreaterThan(0);
      }

      const toneList = toneRounds(lane);
      expect(toneList.length).toBeGreaterThanOrEqual(8);
      for (const round of toneList) {
        expect(round.options).toHaveLength(3);
        expect(new Set(round.options).size).toBe(3);
        expect(round.options).toContain(round.targetTone);
        expect(round.options).toContain(round.partnerTone);
        expect(round.targetTone).not.toBe(round.partnerTone);
      }

      const orders = orderRounds(lane);
      expect(orders.length).toBeGreaterThanOrEqual(5);
      for (const round of orders) {
        expect(round.answer.length).toBeGreaterThanOrEqual(3);
        expect(round.bank).toHaveLength(round.answer.length);
        expect(round.bank.map((t) => t.id)).not.toEqual(round.answer.map((t) => t.id));
        expect(round.answer.map((t) => t.text).join("")).toBe(round.text);
      }
    });
  }
});

describe("PlayCorner", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const clickButton = (match: (button: HTMLButtonElement) => boolean, label: string) =>
    act(async () => {
      const button = [...container.querySelectorAll("button")].find(match);
      expect(button, label).toBeTruthy();
      button?.click();
    });

  for (const lane of ["cantonese", "mandarin"] as const) {
    test(`all three games can be played in ${lane} without browser speech`, async () => {
      const speak = vi.fn();
      vi.stubGlobal("speechSynthesis", { speak, cancel: vi.fn(), getVoices: () => [] });

      await act(async () => root.render(<PlayCorner {...shellProps(lane)} />));

      const pic = pictureRounds(lane)[0];
      const wrongPic = pic.choices.find((choice) => choice.id !== pic.target.id)!;
      await clickButton((b) => b.classList.contains("kd-card") && b.textContent?.includes(wrongPic.text) === true, "wrong pic");
      expect(container.textContent).toContain("Try another");
      await clickButton((b) => b.classList.contains("kd-card") && b.textContent?.includes(pic.target.text) === true, "right pic");
      expect(container.querySelector('.kd-buddy .critter')?.getAttribute("data-mood")).toBe("cheer");
      await clickButton((b) => b.textContent?.trim() === "Next", "next pic");
      expect(container.textContent).toContain("2 /");

      await clickButton((b) => b.getAttribute("role") === "tab" && b.textContent?.includes("Tones") === true, "tones tab");
      const tone = toneRounds(lane)[0];
      const wrongTone = tone.options.find((t) => t !== tone.targetTone)!;
      const rightIndex = tone.options.indexOf(tone.targetTone);
      const wrongIndex = tone.options.indexOf(wrongTone);
      const toneButtons = () => [...container.querySelectorAll<HTMLButtonElement>(".kd-tone-card")];
      await act(async () => toneButtons()[wrongIndex].click());
      expect(container.textContent).toContain("Try another shape");
      await act(async () => toneButtons()[rightIndex].click());
      expect(container.querySelector(".kd-pair-note")?.textContent).toContain(tone.partnerWord);
      await clickButton((b) => b.textContent?.trim() === "Next", "next tone");
      expect(container.textContent).toContain("2 /");

      await clickButton((b) => b.getAttribute("role") === "tab" && b.textContent?.includes("Order") === true, "order tab");
      const order = orderRounds(lane)[0];
      for (const tile of order.bank) {
        await clickButton((b) => b.getAttribute("aria-label") === `Place ${tile.text}`, `wrong order ${tile.text}`);
      }
      expect(container.textContent).toContain("Tap a tile to swap");
      await clickButton((b) => b.textContent?.trim() === "Reset", "reset order");
      for (const tile of order.answer) {
        await clickButton((b) => b.getAttribute("aria-label") === `Place ${tile.text}`, `right order ${tile.text}`);
      }
      expect(container.textContent).toContain("Nice!");
      expect(container.querySelector('.kd-buddy .critter')?.getAttribute("data-mood")).toBe("cheer");
      await clickButton((b) => b.textContent?.trim() === "Next", "next order");
      expect(container.textContent).toContain("2 /");

      expect(speak).not.toHaveBeenCalled();
    });
  }

  test("keyboard arrow switches games and lane switch updates content", async () => {
    await act(async () => root.render(<PlayCorner {...shellProps("cantonese")} />));
    const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map((t) => t.textContent?.trim())).toEqual(["Pictures", "Tones", "Order"]);
    await act(async () => {
      tabs[0].focus();
      tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(container.textContent).toContain(toneRounds("cantonese")[0].word);

    await act(async () => root.render(<PlayCorner {...shellProps("mandarin")} />));
    expect(container.textContent).toContain(toneRounds("mandarin")[0].word);
  });
});
