import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { starterLanguages } from "./languages";
import { starterAudio, starterAudioUrl } from "./starterAudio";
import { openPool } from "./table/openBites";

const phrases = openPool.flat().flatMap((bite) => (bite.kind === "clip" ? [] : bite.phrases.map((phrase) => ({ ...phrase, at: `${bite.id} ${phrase.id}` }))));
const [KBPS, FRAME_MS] = [48, 24];

test("every starter phrase has its own recording of the length it claims", () => {
  expect(phrases).toHaveLength(168);
  for (const { at, audio } of phrases) {
    expect(audio, at).not.toBeNull();
    const file = readFileSync(`frontend/public${starterAudioUrl(audio!.ref)}`);
    expect([file[0], file[1] & 0xe0], `${at} is an MP3`).toEqual([0xff, 0xe0]);
    expect(Math.abs((file.length * 8) / KBPS - audio!.durationMs), `${at} length`).toBeLessThan(FRAME_MS * 4);
    expect(audio!.durationMs, at).toBeGreaterThan(500);
  }
  expect(new Set(phrases.map(({ audio }) => audio!.ref.path)).size).toBe(phrases.length);
});

test("no recording is left over from a phrase that is gone", () => {
  const files = starterLanguages.flatMap((lane) => readdirSync(`frontend/public/starter-audio/${lane}`).map((name) => `${lane}/${name}`));
  expect(files.sort()).toEqual(phrases.map(({ audio }) => audio!.ref.path).sort());
});

test("an edited phrase does not play its old words, and a Fridge file is not looked for here", () => {
  expect(starterAudio("cantonese", "no-sneaking-bites", "p1", "唔准偷食！")).not.toBeNull();
  expect(starterAudio("cantonese", "no-sneaking-bites", "p1", "唔准偷食呀！")).toBeNull();
  expect(starterAudio("spanish", "no-sneaking-bites", "p1", "Hola")).toBeNull();
  expect(starterAudioUrl({ label: "sprout-watch-feed", path: "clips/a.m4a" })).toBeNull();
});
