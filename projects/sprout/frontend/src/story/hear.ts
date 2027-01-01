import type { SpeechTarget } from "../../../src/contracts/speech.ts";
import type { UserPrefs } from "../../../src/contracts/words.ts";
import { scoreContour, trackF0 } from "../pitch";
import { checkTurn } from "../speech/checkTurn";
import type { TurnOutcome } from "../speech/machine";
import { MIC_RATE } from "../speech/mic";
import { segmentSyllables } from "../speech/spans";
import { syllablesOf } from "./lines";
import { tuneFit } from "./tuneFit";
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

const SHORTEST_FRAMES = 20;
const TAIL_SHARE = 0.3;
const TAIL_FRAMES = 12;
const RISING_ST = 2.5;
/** A voice tracker that slips jumps an octave. People asking a question do not climb this far this fast. */
const MOST_RISING_ST = 11;
const MOST_STEP_ST = 2;
const NEAR_TOP_ST = 1;
const middle = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

/**
 * Whether the voice climbs to its highest point at the very end, the way an English question does.
 * Only a long, smooth climb counts. A creak, a cough or a light last syllable is not a question.
 */
export function rises(pcm: Float32Array): boolean {
  const { st10 } = trackF0(pcm, MIC_RATE);
  const voiced = st10.flatMap((value) => (value === null ? [] : [value / 10]));
  if (voiced.length < SHORTEST_FRAMES) return false;
  const last = st10.findLastIndex((value) => value !== null);
  const from = Math.max(st10.slice(0, last).lastIndexOf(null) + 1, last + 1 - Math.max(TAIL_FRAMES, Math.round(voiced.length * TAIL_SHARE)));
  const tail = st10.slice(from, last + 1).map((value) => (value ?? 0) / 10);
  if (tail.length < TAIL_FRAMES) return false;
  const third = Math.floor(tail.length / 3);
  const [start, half, end] = [tail.slice(0, third), tail.slice(third, -third), tail.slice(-third)].map(middle);
  const climb = middle(tail.slice(-4)) - middle(tail.slice(0, 4));
  const smooth = tail.every((value, i) => i === 0 || Math.abs(value - tail[i - 1]) <= MOST_STEP_ST);
  const top = [...voiced].sort((a, b) => a - b)[Math.floor(voiced.length * 0.9)];
  return smooth && start < half && half < end && climb >= RISING_ST && climb <= MOST_RISING_ST && end >= top - NEAR_TOP_ST;
}

const plain = (reading: string) => reading.normalize("NFC").toLowerCase().trim();
const withoutTone = (reading: string) => reading.normalize("NFD").replace(/[\u0300\u0301\u0304\u030c1-6]/g, "").toLowerCase().trim();
const MOST_MARKED = 0.5;

/**
 * The syllables worth hearing again. The tune has to be clearly another one, and the speech service has to have heard
 * the same sound on another tone. The tune alone marks about one good line in ten, so offline nothing is marked.
 * When most of a line looks off, the check is lost, not the learner.
 */
export function worthHearing({ result, contour }: TurnOutcome): number[] {
  const off = result.syllables.flatMap(({ index, reading, heardReading }) => {
    if (result.mode !== "full" || contour.syllables[index]?.match !== "off") return [];
    const agrees = heardReading !== null && plain(heardReading) !== plain(reading) && withoutTone(heardReading) === withoutTone(reading);
    return agrees ? [index] : [];
  });
  return off.length <= result.syllables.length * MOST_MARKED ? off : [];
}

/** A shout, on the scale of `peak`. Phones differ a lot, so below it the learner's own speaking voice is the measure. */
const LOUD = 0.38;
const FAINT = 0.17;
const LOUDER = 1.3;

/** Whether a shout was clearly not one. Only the first try can fail: after that, whatever was heard is loud enough. */
export function tooQuiet({ peak, before }: { peak: number; before: number | null }, tries: number): boolean {
  if (tries > 0 || peak >= LOUD) return false;
  return peak < (before === null ? FAINT : before * LOUDER);
}

/** How far the two lines must be apart, in semitones, before the tune counts as clear. */
const CLEAR_ST = 1;
const HEIGHT_WEIGHT = 0.5;
/** The same for how well each line fits as a whole, which is an average over every moment. */
const CLEAR_FIT_ST = 0.1;

export type Which = 0 | 1 | "unclear";

interface Witness {
  /** The line it heard. Null when it could not tell. */
  heard: 0 | 1 | null;
  /** Whether it is sure enough to say that something else was said. */
  sure: boolean;
}

/** Compares the syllables that differ, cutting the line up once for each of the two. Both cuts must agree. */
function bySyllable(targets: readonly SpeechTarget[], differing: readonly number[], pcm: Float32Array, prefs: Prefs): Witness {
  const track = trackF0(pcm, MIC_RATE);
  const gaps = targets.flatMap(({ lane, syllables }) => {
    const spans = segmentSyllables(track, lane, syllables);
    const [first, second] = targets.map((target) => scoreContour(track, spans, target, null, prefs.voice_ref).syllables);
    const apart = ({ slopeSt, heightSt }: (typeof first)[number]) => (slopeSt === null ? null : Math.abs(slopeSt) + HEIGHT_WEIGHT * Math.abs(heightSt ?? 0));
    const each = differing.flatMap((index) => {
      const [a, b] = [apart(first[index]), apart(second[index])];
      return a === null || b === null ? [] : [a - b];
    });
    return each.length === 0 ? [] : [each.reduce((sum, gap) => sum + gap, 0) / each.length];
  });
  if (gaps.length === 0 || gaps.some((gap) => Math.sign(gap) !== Math.sign(gaps[0]))) return { heard: null, sure: false };
  return { heard: gaps[0] < 0 ? 0 : 1, sure: gaps.length === targets.length && gaps.every((gap) => Math.abs(gap) >= CLEAR_ST) };
}

function byWholeLine(targets: readonly SpeechTarget[], pcm: Float32Array): Witness {
  const track = trackF0(pcm, MIC_RATE);
  const [first, second] = targets.map(({ syllables }) => tuneFit(track, syllables.map(({ tone }) => tone)));
  if (first === null || second === null || Math.abs(first - second) < CLEAR_FIT_ST) return { heard: null, sure: false };
  return { heard: first < second ? 0 : 1, sure: true };
}

/** What the speech service made of the syllables that differ. It leans toward likely sentences, so it never decides alone. */
async function byService(targets: readonly SpeechTarget[], differing: readonly number[], take: Take): Promise<0 | 1 | null> {
  if (!take.online) return null;
  const outcome = await checkTurn({ target: targets[0], pcm: take.pcm, nativeF0: null, voice: take.prefs.voice_ref, signal: take.signal }, true);
  if (outcome?.result.mode !== "full") return null;
  const votes = differing.flatMap((index) => {
    const heard = outcome.result.syllables[index]?.heardReading;
    return heard ? targets.flatMap((target, which) => (plain(heard) === plain(target.syllables[index].reading) ? [which] : [])) : [];
  });
  if (votes.length === 0 || votes.some((vote) => vote !== votes[0])) return null;
  return votes[0] === 0 ? 0 : 1;
}

/**
 * Which of two lines was said, when they differ only in tune. `wanted` is the one the learner meant to say.
 * Telling them they said the other one takes two sure witnesses and nobody against. The line they meant takes one.
 * Anything less is unclear, and then they say it again or tap.
 */
export async function whichOf(pair: readonly [Line, Line], wanted: 0 | 1, take: Take): Promise<Which> {
  const { lane, pcm, prefs } = take;
  const targets = [targetOf(lane, pair[0], prefs), targetOf(lane, pair[1], prefs)];
  const differing = targets[0].syllables.flatMap(({ reading }, index) => (plain(reading) === plain(targets[1].syllables[index]?.reading ?? "") ? [] : [index]));
  const service = await byService(targets, differing, take);
  const tune = [bySyllable(targets, differing, pcm, prefs), byWholeLine(targets, pcm)];
  const other = wanted === 0 ? 1 : 0;
  const forOther = tune.filter(({ heard, sure }) => heard === other && sure).length;
  const forWanted = tune.filter(({ heard, sure }) => heard === wanted && sure).length;
  // A tune spills into the next syllable, so in the middle of a line even a native speaker can sound like the other one.
  const spills = differing[differing.length - 1] < targets[0].syllables.length - 1;
  if (forOther === 2 && (spills ? service === other : service !== wanted)) return other;
  if (forOther === 0 && (forWanted > 0 || service === wanted) && service !== other) return wanted;
  return "unclear";
}
