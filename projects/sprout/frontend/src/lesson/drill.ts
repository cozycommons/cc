import type { LaneType } from "../../../src/contracts/watch.ts";
import { hanOf } from "../../../src/contracts/watch.ts";
import { isScored, isSupportedLanguage } from "../languages";
import { fetchFridgeJson, isSafeFridgeMemberPath } from "../fridgeData";
import type { ShadowRequest } from "../shell";
import { syllablesOf } from "../words/syllables";

export interface DrillLine {
  id: string;
  text: string;
  simplified: string;
  reading: string;
  english: string;
  audio: { path: string; ms: number; coach: boolean } | null;
}

export type Drill =
  | { kind: "listen" | "say"; lane: LaneType; lines: DrillLine[] }
  | { kind: "write"; lane: LaneType; prompt: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseLine(raw: unknown): DrillLine | null {
  if (!isRecord(raw)) return null;
  const { id, text, simplified, reading, english, audio, voice, ms } = raw;
  if (typeof id !== "string" || typeof text !== "string" || typeof reading !== "string" || typeof english !== "string") {
    return null;
  }
  return {
    id,
    text,
    simplified: typeof simplified === "string" ? simplified : text,
    reading,
    english,
    audio: isSafeFridgeMemberPath(audio)
      ? { path: audio, ms: typeof ms === "number" && ms > 0 ? ms : 0, coach: voice === "coach" }
      : null,
  };
}

export function parseDrill(raw: unknown): Drill {
  if (isRecord(raw)) {
    const lane: LaneType = isSupportedLanguage(raw.lane) ? raw.lane : "mandarin";
    if (raw.kind === "write" && typeof raw.prompt === "string" && raw.prompt.trim()) {
      return { kind: "write", lane, prompt: raw.prompt.trim() };
    }
    if ((raw.kind === "listen" || raw.kind === "say") && isScored(lane) && Array.isArray(raw.lines)) {
      const parsed = raw.lines.map(parseLine).filter((line): line is DrillLine => line !== null);
      const lines = raw.kind === "listen" ? parsed.filter((line) => line.audio) : parsed;
      if (lines.length > 0) return { kind: raw.kind, lane, lines };
    }
  }
  throw new Error("Malformed lesson practice.");
}

export async function loadDrill(libraryId: string, path: string, signal: AbortSignal): Promise<Drill> {
  return parseDrill((await fetchFridgeJson<unknown>(libraryId, path, { signal })).data);
}

const soundAlike = (...groups: string[]) =>
  new Map(groups.flatMap((group) => Array.from(group, (char) => [char, group[0]] as const)));
const SAME_SOUND: Partial<Record<LaneType, Map<string, string>>> = {
  mandarin: soundAlike("他她它牠祂", "的得地", "你妳", "在再", "做作", "坐座"),
  cantonese: soundAlike("他她它牠祂", "你妳"),
};
const plainHan = (lane: LaneType, char: string) => SAME_SOUND[lane]?.get(char) ?? char;
const plainReading = (value: string) =>
  value
    .toLowerCase()
    .normalize("NFD")
    .replace(/u:|v/g, "u")
    .replace(/[^a-z]/g, "");

function plainAnswer(lane: LaneType, answer: string): string {
  return Array.from(answer.normalize("NFC"), (char) => (hanOf(char) ? plainHan(lane, char) : plainReading(char) || " "))
    .join("")
    .replace(/ +/g, " ");
}

export function heardSyllables(
  lane: LaneType,
  line: Pick<DrillLine, "text" | "simplified" | "reading">,
  answer: string,
): boolean[] {
  const traditional = Array.from(hanOf(line.text));
  const simplified = Array.from(hanOf(line.simplified));
  const readings = line.reading.split(/\s+/).filter(Boolean);
  const accepted = traditional.map((char, index) => [
    ...new Set([plainHan(lane, char), plainHan(lane, simplified[index] ?? char), plainReading(readings[index] ?? "")].filter(Boolean)),
  ]);
  const said = plainAnswer(lane, answer.replace(/u:/gi, "v"));
  const best = Array.from({ length: accepted.length + 1 }, () => Array.from({ length: said.length + 1 }, () => 0));
  const matched = (syllable: number, at: number) =>
    accepted[syllable].filter((form) => said.startsWith(form, at)).map((form) => at + form.length);
  for (let syllable = accepted.length - 1; syllable >= 0; syllable -= 1) {
    for (let at = said.length; at >= 0; at -= 1) {
      best[syllable][at] = Math.max(
        best[syllable + 1][at],
        at < said.length ? best[syllable][at + 1] : 0,
        ...matched(syllable, at).map((end) => 1 + best[syllable + 1][end]),
      );
    }
  }
  const heard: boolean[] = [];
  let at = 0;
  for (let syllable = 0; syllable < accepted.length; syllable += 1) {
    while (at < said.length && best[syllable][at + 1] === best[syllable][at]) at += 1;
    const end = matched(syllable, at).find((next) => 1 + best[syllable + 1][next] === best[syllable][at]);
    heard.push(end !== undefined);
    if (end !== undefined) at = end;
  }
  return heard;
}

export function sayRequest(lane: LaneType, line: DrillLine, label: string, onPass: () => void): ShadowRequest | null {
  const syllables = syllablesOf(lane, line.text, line.reading);
  if (!syllables || !isScored(lane)) return null;
  return {
    lane,
    text: line.text,
    english: line.english,
    syllables: syllables.map((syllable) => ({ ...syllable, asrOk: true })),
    audio: line.audio && { ref: { label, path: line.audio.path }, leadMs: 0, durationMs: line.audio.ms },
    f0: null,
    onResult: (_, passed) => {
      if (passed) onPass();
    },
  };
}
