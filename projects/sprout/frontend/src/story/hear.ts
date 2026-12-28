import type { SpeechTarget } from "../../../src/contracts/speech.ts";
import type { UserPrefs } from "../../../src/contracts/words.ts";
import { trackF0 } from "../pitch";
import { checkTurn } from "../speech/checkTurn";
import type { TurnOutcome } from "../speech/machine";
import { MIC_RATE } from "../speech/mic";
import { syllablesOf } from "./lines";
import type { Line, StoryLane } from "./types";

type Prefs = Pick<UserPrefs, "strictness" | "heritage_tolerance" | "voice_ref">;

export function targetOf(lane: StoryLane, line: Line, prefs: Prefs): SpeechTarget {
  const syllables = syllablesOf(lane, line);
  if (!syllables) throw new Error(`No reading for each character of ${line.text}`);
  return {
    turnId: crypto.randomUUID(),
    lane,
    text: line.text,
    syllables: syllables.map((syllable) => ({ ...syllable, asrOk: true })),
    strictness: prefs.strictness,
    heritageTolerance: prefs.heritage_tolerance,
    sampleRate: MIC_RATE,
  };
}

interface Take {
  lane: StoryLane;
  pcm: Float32Array;
  prefs: Prefs;
  /** Whether Sprout's speech service is there to listen as well. */
  online: boolean;
  signal: AbortSignal;
}

/** Sprout's own tone check on one line. Null when no voice was heard. */
export function judge(line: Line, { lane, pcm, prefs, online, signal }: Take): Promise<TurnOutcome | null> {
  const target = targetOf(lane, line, prefs);
  return checkTurn({ target, pcm, nativeF0: null, voice: prefs.voice_ref, signal }, online);
}

const TAIL_SHARE = 0.3;
const EDGE_FRAMES = 6;
const SHORTEST_FRAMES = 20;
const RISING_ST = 2.5;
const END_FRAMES = 4;
const NEAR_TOP_ST = 1;
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
const middle = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

/**
 * Whether the voice climbs to its highest point at the very end, the way an English question does.
 * A light last syllable that only sits higher than the one before it does not count.
 */
export function rises(pcm: Float32Array): boolean {
  const voiced = trackF0(pcm, MIC_RATE).st10.flatMap((value) => (value === null ? [] : [value / 10]));
  if (voiced.length < SHORTEST_FRAMES) return false;
  const tail = voiced.slice(-Math.max(EDGE_FRAMES * 2, Math.round(voiced.length * TAIL_SHARE)));
  const end = middle(tail.slice(-END_FRAMES));
  const top = [...voiced].sort((a, b) => a - b)[Math.floor(voiced.length * 0.9)];
  return end - middle(tail.slice(0, EDGE_FRAMES)) >= RISING_ST && end >= top - NEAR_TOP_ST;
}

/** How far the two lines must be apart, in semitones, before the tune alone decides. */
const CLEAR_ST = 1;
const HEIGHT_WEIGHT = 0.5;

export type Which = 0 | 1 | "unclear" | "silent";

const plain = (reading: string) => reading.normalize("NFC").toLowerCase().trim();

/**
 * Which of two lines was said, when they differ only in tune.
 * The tune decides when it is clear. The speech service breaks a tie. Otherwise nobody guesses.
 */
export async function whichOf(pair: readonly [Line, Line], take: Take): Promise<Which> {
  const { lane, pcm, prefs, online, signal } = take;
  const targets = [targetOf(lane, pair[0], prefs), targetOf(lane, pair[1], prefs)] as const;
  const check = (target: SpeechTarget, ask: boolean) =>
    checkTurn({ target, pcm, nativeF0: null, voice: prefs.voice_ref, signal }, ask);
  const [first, second] = await Promise.all([check(targets[0], online), check(targets[1], false)]);
  if (!first && !second) return "silent";
  if (!first || !second) return "unclear";

  const differing = targets[0].syllables.flatMap((syllable, index) =>
    plain(syllable.reading) === plain(targets[1].syllables[index]?.reading ?? "") ? [] : [index],
  );
  const apart = (outcome: TurnOutcome, index: number) => {
    const { heightSt = null, slopeSt = null } = outcome.contour.syllables[index] ?? {};
    return slopeSt === null ? null : Math.abs(slopeSt) + HEIGHT_WEIGHT * Math.abs(heightSt ?? 0);
  };
  const gaps = differing.flatMap((index) => {
    const [a, b] = [apart(first, index), apart(second, index)];
    return a === null || b === null ? [] : [a - b];
  });
  if (gaps.length > 0 && Math.abs(mean(gaps)) >= CLEAR_ST) return mean(gaps) < 0 ? 0 : 1;

  if (first.result.mode !== "full") return "unclear";
  const votes = differing.flatMap((index) => {
    const heard = first.result.syllables[index]?.heardReading;
    if (!heard) return [];
    return targets.flatMap((target, which) => (plain(heard) === plain(target.syllables[index].reading) ? [which] : []));
  });
  if (votes.length === 0 || votes.some((vote) => vote !== votes[0])) return "unclear";
  return votes[0] === 0 ? 0 : 1;
}
