import { existsSync, readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { starterLanguages, type StarterLanguage } from "./languages";
import { expectRecording } from "./mp3.testing";
import { checkIsRecorded, spokenCheckLines } from "./onboarding/items";
import { stopSpeaking } from "./speech";
import { lineAudioUrl, sayLine, type SpokenLine } from "./spokenLines";
import manifest from "./spokenLines.json";
import type { Recordings } from "./starterAudio";
import { lessons } from "./story/lessons";

/** Every line in a story, however deep. */
function linesIn(value: unknown): SpokenLine[] {
  if (Array.isArray(value)) return value.flatMap(linesIn);
  if (typeof value !== "object" || value === null) return [];
  return "id" in value && "text" in value ? [value as SpokenLine] : Object.values(value).flatMap(linesIn);
}

const linesOf = (lane: StarterLanguage) => {
  const told = lessons.filter((lesson) => lesson.lanes.includes(lane)).flatMap((lesson) => linesIn(lesson.story(lane)));
  return [...new Map([...spokenCheckLines(lane), ...told].map((line) => [`${line.id} ${line.text}`, line])).values()];
};

describe("recordings of the check and the stories", () => {
  test("every spoken line has a name of its own", () => {
    expect(starterLanguages.map((lane) => linesOf(lane).length)).toEqual([44, 64]);
    for (const lane of starterLanguages) {
      const ids = linesOf(lane).map(({ id }) => id);
      expect(new Set(ids).size, lane).toBe(ids.length);
      for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    }
  });

  test("each recording says the words of its line, and none is left over", () => {
    const names = Object.keys(manifest).sort();
    for (const [name, { text, durationMs }] of Object.entries(manifest as Record<string, { text: string; durationMs: number }>)) {
      const [lane, id] = name.split("/") as [StarterLanguage, string];
      expect(linesOf(lane).find((line) => line.id === id.replace(/-other$/, ""))?.text, name).toBe(text);
      expectRecording(`frontend/public/spoken-lines/${name}.mp3`, durationMs, name);
    }
    const files = starterLanguages.flatMap((lane) => {
      const folder = `frontend/public/spoken-lines/${lane}`;
      return existsSync(folder) ? readdirSync(folder).map((file) => `${lane}/${file.replace(/\.mp3$/, "")}`) : [];
    });
    expect(files.sort()).toEqual(names);
  });

  test("every line is recorded, so a device with no Chinese voice can play them all", () => {
    for (const lane of starterLanguages) {
      expect(checkIsRecorded(lane), lane).toBe(true);
      expect(linesOf(lane).filter((line) => !lineAudioUrl(lane, line)).map(({ id }) => id), lane).toEqual([]);
    }
  });

  test("a recording plays only while its words match exactly", () => {
    const recordings: Recordings = {
      "cantonese/check-t1-2": { text: "糖", durationMs: 600 },
      "cantonese/check-t1-2-other": { text: "糖", durationMs: 600 },
      "cantonese/check-m1": { text: "唔該婆婆。", durationMs: 900 },
    };
    const url = (line: SpokenLine, other = false) => lineAudioUrl("cantonese", line, other, recordings);
    expect(url({ id: "check-m1", text: "唔該婆婆。" })).toBe("/spoken-lines/cantonese/check-m1.mp3");
    expect(url({ id: "check-m1", text: "唔該婆婆！" })).toBeNull();
    expect(url({ id: "check-m2", text: "唔該婆婆。" })).toBeNull();
    expect(url({ id: "check-m1", text: "唔該婆婆。" }, true), "one voice is better than none").toBe("/spoken-lines/cantonese/check-m1.mp3");
    expect(url({ id: "check-t1-2", text: "糖" }, true)).toBe("/spoken-lines/cantonese/check-t1-2-other.mp3");
    expect(lineAudioUrl("mandarin", { id: "check-m1", text: "唔該婆婆。" }, false, recordings)).toBeNull();
  });
});

describe("playing a line", () => {
  const read: string[] = [];
  beforeEach(() => {
    read.length = 0;
    vi.stubGlobal("SpeechSynthesisUtterance", class { onend: (() => void) | null = null; constructor(readonly text: string) {} });
    vi.stubGlobal("speechSynthesis", {
      getVoices: () => [],
      cancel: () => {},
      speak: (utterance: { text: string; onend: () => void }) => {
        read.push(utterance.text);
        utterance.onend();
      },
    });
  });
  afterEach(() => {
    stopSpeaking();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test("the device voice reads a line with no recording, in the tone it is said with", async () => {
    await sayLine({ id: "never-recorded", text: "糖", sounds: "躺" }, "cantonese");
    await sayLine({ id: "one-word-nothing", text: "唔該！" }, "cantonese");
    expect(read).toEqual(["躺", "唔該！"]);
  });

  test("a recording that never begins gives way to the device voice", async () => {
    vi.useFakeTimers();
    const { playPhraseAudio } = await import("./speech");
    vi.stubGlobal("Audio", class { pause() {} play() { return new Promise(() => {}); } });
    const told = playPhraseAudio("/spoken-lines/cantonese/a.mp3", "唔該！", "cantonese");
    await vi.advanceTimersByTimeAsync(4_100);
    await told;
    expect(read).toEqual(["唔該！"]);
  });
});
