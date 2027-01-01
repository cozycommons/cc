import { readFileSync } from "node:fs";
import { expect } from "vitest";

const [KBPS, FRAME_MS] = [48, 24];

/** A recording that ships with the site is a plain 48 kbps MP3 with nothing before its first frame, as long as it claims. */
export function expectRecording(path: string, durationMs: number, name: string): void {
  const file = readFileSync(path);
  expect([file[0], file[1] & 0xe0], `${name} is an MP3`).toEqual([0xff, 0xe0]);
  expect(Math.abs((file.length * 8) / KBPS - durationMs), `${name} length`).toBeLessThan(FRAME_MS * 4);
}
