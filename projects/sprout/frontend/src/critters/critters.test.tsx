import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Avatar, avatarIds } from "../Avatar";
import { Critter, type CritterMood } from "./Critter";
import { Scene } from "./Scene";
import { timeOfDayOf, type TimeOfDay } from "./timeOfDay";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const moods: readonly CritterMood[] = ["idle", "wave", "listen", "check", "cheer"];
const times: readonly TimeOfDay[] = ["morning", "day", "evening", "night"];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("timeOfDayOf", () => {
  test.each([
    [0, "night"], [4, "night"], [5, "morning"], [10, "morning"],
    [11, "day"], [16, "day"], [17, "evening"], [19, "evening"],
    [20, "night"], [23, "night"],
  ] as const)("hour %i maps to %s", (hour, expected) => {
    expect(timeOfDayOf(hour)).toBe(expected);
    expect(timeOfDayOf(new Date(2026, 5, 10, hour, 30))).toBe(expected);
  });

  test("normalizes out-of-range and invalid inputs", () => {
    expect(timeOfDayOf(29)).toBe("morning");
    expect(timeOfDayOf(-2)).toBe("night");
    expect(timeOfDayOf(Number.NaN)).toBe("day");
    expect(timeOfDayOf(new Date("invalid"))).toBe("day");
  });
});

describe("Critter and Avatar", () => {
  test("every animal has a distinct silhouette and renders every mood", () => {
    const skulls = new Set<string>();
    for (const id of avatarIds) {
      act(() => root.render(<Critter id={id} mood="idle" />));
      const clipPath = container.querySelector("clipPath path")?.getAttribute("d") ?? "";
      skulls.add(clipPath);
      for (const mood of moods) {
        act(() => root.render(<Critter id={id} mood={mood} />));
        expect(container.querySelector(".critter")?.getAttribute("data-mood")).toBe(mood);
      }
    }
    expect(skulls.size).toBe(avatarIds.length);
  });

  test("tapping a critter plays one tap reaction and settles", () => {
    vi.useFakeTimers();
    const onReact = vi.fn();
    act(() => root.render(<Critter id="red-panda" mood="idle" onReact={onReact} />));
    const svg = container.querySelector<SVGSVGElement>(".critter");
    expect(svg?.getAttribute("data-react")).toBeNull();

    act(() => {
      svg?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(svg?.getAttribute("data-react")).toBe("tap");
    expect(onReact).toHaveBeenCalledExactlyOnceWith("tap");

    act(() => vi.advanceTimersByTime(700));
    expect(svg?.getAttribute("data-react")).toBeNull();
  });

  test("interactive critter supports keyboard activation", () => {
    vi.useFakeTimers();
    const onReact = vi.fn();
    act(() => root.render(<Avatar id="shiba" size={72} interactive label="Shiba buddy" onReact={onReact} />));
    const svg = container.querySelector<SVGSVGElement>(".critter");
    expect(svg?.getAttribute("role")).toBe("button");
    expect(svg?.getAttribute("tabindex")).toBe("0");

    act(() => {
      svg?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(svg?.getAttribute("data-react")).toBe("tap");
    expect(onReact).toHaveBeenCalledExactlyOnceWith("tap");
  });

  test("finishing into cheer or bumping reactKey plays one done reaction", () => {
    vi.useFakeTimers();
    const onReact = vi.fn();
    act(() => root.render(<Critter id="calico-cat" mood="idle" onReact={onReact} />));
    const svg = container.querySelector<SVGSVGElement>(".critter");
    expect(svg?.getAttribute("data-react")).toBeNull();

    act(() => root.render(<Critter id="calico-cat" mood="cheer" onReact={onReact} />));
    expect(svg?.getAttribute("data-react")).toBe("done");
    expect(onReact).toHaveBeenCalledExactlyOnceWith("done");

    act(() => vi.advanceTimersByTime(1050));
    expect(svg?.getAttribute("data-react")).toBeNull();

    act(() => root.render(<Critter id="calico-cat" mood="idle" reactKey={1} onReact={onReact} />));
    expect(svg?.getAttribute("data-react")).toBe("done");
    expect(onReact).toHaveBeenCalledTimes(2);
  });

  test("interactive false disables tap reactions", () => {
    const onReact = vi.fn();
    act(() => root.render(<Critter id="frog" interactive={false} onReact={onReact} />));
    const svg = container.querySelector<SVGSVGElement>(".critter");
    act(() => {
      svg?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(svg?.getAttribute("data-react")).toBeNull();
    expect(onReact).not.toHaveBeenCalled();
  });
});

describe("Scene", () => {
  test("cantonese and mandarin scenes render distinct landmarks across all times of day", () => {
    for (const time of times) {
      act(() => root.render(<Scene lane="cantonese" time={time} />));
      const hk = container.querySelector(".scene");
      expect(hk?.getAttribute("data-time")).toBe(time);
      expect(hk?.querySelector(".sc-ferry")).toBeTruthy();
      expect(hk?.querySelector(".sc-wheel")).toBeTruthy();
      expect(hk?.querySelector(".sc-neon")).toBeTruthy();
      expect(hk?.querySelector(".sc-lantern")).toBeNull();

      act(() => root.render(<Scene lane="mandarin" time={time} />));
      const tw = container.querySelector(".scene");
      expect(tw?.getAttribute("data-time")).toBe(time);
      expect(tw?.querySelector(".sc-lantern")).toBeTruthy();
      expect(tw?.querySelector(".sc-bamboo")).toBeTruthy();
      expect(tw?.querySelector(".sc-gondola")).toBeTruthy();
      expect(tw?.querySelector(".sc-ferry")).toBeNull();
    }
  });

  test("pauses animations when scrolled off screen and resumes on entry", () => {
    let callback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    class FakeObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        callback = cb;
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", FakeObserver);

    act(() => root.render(<Scene lane="cantonese" time="evening" />));
    const scene = container.querySelector(".scene");
    expect(scene?.getAttribute("data-paused")).toBeNull();

    act(() => callback?.([{ isIntersecting: false }]));
    expect(scene?.getAttribute("data-paused")).toBe("true");

    act(() => callback?.([{ isIntersecting: true }]));
    expect(scene?.getAttribute("data-paused")).toBeNull();
  });
});

describe("critters CSS animation constraints", () => {
  const files = [
    "frontend/src/critters/critters.css",
    "frontend/src/critters/scene.css",
    "frontend/src/critters/bubble.css",
  ];

  test("keyframes only animate transform and opacity", () => {
    for (const file of files) {
      const css = readFileSync(file, "utf8");
      let at = 0;
      let count = 0;
      while ((at = css.indexOf("@keyframes", at)) !== -1) {
        const open = css.indexOf("{", at);
        let depth = 1;
        let cursor = open + 1;
        while (cursor < css.length && depth > 0) {
          if (css[cursor] === "{") depth += 1;
          else if (css[cursor] === "}") depth -= 1;
          cursor += 1;
        }
        const body = css.slice(open + 1, cursor - 1);
        const props = [...body.matchAll(/([a-z-]+)\s*:/g)].map((item) => item[1]);
        expect(props.length, file).toBeGreaterThan(0);
        for (const prop of props) {
          expect(["transform", "opacity"], `${file}: ${prop}`).toContain(prop);
        }
        count += 1;
        at = cursor;
      }
      expect(count, file).toBeGreaterThan(0);
    }
  });

  test("reduced motion stops animations and off-screen scenes pause", () => {
    const crittersCss = readFileSync("frontend/src/critters/critters.css", "utf8");
    const sceneCss = readFileSync("frontend/src/critters/scene.css", "utf8");
    expect(crittersCss).toContain("prefers-reduced-motion: reduce");
    expect(sceneCss).toContain("prefers-reduced-motion: reduce");
    expect(sceneCss).toContain("animation-play-state: paused");
  });
});
