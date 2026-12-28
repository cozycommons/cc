import type { Copied } from "../../../src/levels/check.ts";
import type { VoiceRef } from "../../../src/contracts/words.ts";
import type { StarterLanguage } from "../languages";
import { trackF0, type F0Track } from "../pitch";

const HOP_MS = 10;
const SMOOTH = 3;
/** How far the voice must drop between two syllables, in decibels. */
const DIP_DB = 1.6;
const BELOW_PEAK_DB = 24;
/** One syllable at a lively speaking speed. */
const SYLLABLE_MS = 200;
/** How near a sound must be to a voice to count as speech. */
const NEAR_VOICE = 12;

/** Loudness in decibels, one value for each 10 ms. */
function loudness(pcm: Float32Array, sampleRate: number): number[] {
  const hop = Math.round((sampleRate * HOP_MS) / 1000);
  const raw = Array.from({ length: Math.floor(pcm.length / hop) }, (_, i) => {
    let energy = 0;
    for (let n = i * hop; n < (i + 1) * hop; n++) energy += pcm[n] * pcm[n];
    return energy / hop;
  });
  return raw.map((_, i) => {
    const near = raw.slice(Math.max(0, i - SMOOTH), i + SMOOTH + 1);
    return 10 * Math.log10(near.reduce((sum, value) => sum + value, 0) / near.length + 1e-9);
  });
}

/**
 * Roughly how many syllables were spoken: loud peaks with a dip between them. Fluent speech joins syllables and
 * leaves no dip, so the time spent speaking sets the least it can be. It leans high: the learner's own word is the
 * other witness, and a fluent speaker must not be failed for speaking fast.
 */
export function countSyllables(pcm: Float32Array, sampleRate: number, track: F0Track = trackF0(pcm, sampleRate)): number {
  const levels = loudness(pcm, sampleRate);
  const top = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.98)] ?? -90;
  const floor = Math.max(-55, top - BELOW_PEAK_DB);
  const voiced = (at: number, near = 3) => track.st10.slice(Math.max(0, at - near), at + near + 1).some((value) => value !== null);

  const peaks: number[] = [];
  let peak = -1;
  let low = -Infinity;
  levels.forEach((level, at) => {
    if (peak < 0) {
      low = Math.min(low === -Infinity ? level : low, level);
      if (level > floor && level - low >= DIP_DB) peak = at;
      return;
    }
    if (level > levels[peak]) peak = at;
    else if (levels[peak] - level >= DIP_DB) {
      if (voiced(peak)) peaks.push(peak);
      peak = -1;
      low = level;
    }
  });
  if (peak >= 0 && voiced(peak)) peaks.push(peak);

  const spokenMs = levels.filter((level, at) => level > floor && voiced(at, NEAR_VOICE)).length * HOP_MS;
  return Math.max(peaks.length, Math.round(spokenMs / SYLLABLE_MS));
}

interface Run {
  from: number;
  to: number;
}

const SHORTEST_WORD_MS = 90;
const JOINED_MS = 60;

/** The two spoken words. When they run together, the voice is cut in the middle. */
function twoWords(track: F0Track): [Run, Run] | null {
  const runs: Run[] = [];
  track.st10.forEach((value, at) => {
    if (value === null) return;
    const last = runs[runs.length - 1];
    if (last && (at - last.to) * track.stepMs <= JOINED_MS) last.to = at;
    else runs.push({ from: at, to: at });
  });
  const long = runs.filter(({ from, to }) => (to - from) * track.stepMs >= SHORTEST_WORD_MS).sort((a, b) => b.to - b.from - (a.to - a.from));
  if (long.length === 0) return null;
  if (long.length >= 2) {
    const [first, second] = long.slice(0, 2).sort((a, b) => a.from - b.from);
    return [first, second];
  }
  const [{ from, to }] = long;
  if ((to - from) * track.stepMs < SHORTEST_WORD_MS * 3) return null;
  const middle = Math.round((from + to) / 2);
  return [{ from, to: middle }, { from: middle + 1, to }];
}

/** How far the voice moves over a word, in semitones. The first and last bits of a word are where the voice settles. */
function moved({ st10 }: F0Track, { from, to }: Run): number {
  const values = st10.slice(from, to + 1).filter((value) => value !== null);
  const inner = values.slice(Math.floor(values.length * 0.1), Math.ceil(values.length * 0.95));
  const third = Math.max(1, Math.floor(inner.length / 3));
  const mean = (part: readonly number[]) => part.reduce((sum, value) => sum + value, 0) / part.length;
  return (mean(inner.slice(-third)) - mean(inner.slice(0, third))) / 10;
}

function heightOf({ st10 }: F0Track, { from, to }: Run): number {
  const values = st10.slice(from, to + 1).filter((value) => value !== null).sort((a, b) => a - b);
  return (values[Math.floor(values.length / 2)] ?? 0) / 10;
}

/** From here the two words are clearly different. Between this and `SAME_ST` nobody can tell. */
const DIFFERENT_ST = 1.5;
const SAME_ST = 0.5;
/** Two words this far apart in height were not said alike, whatever they did in between. Native speakers do this too. */
const FAR_ST = 3;
const CLEAR_WORD_MS = 150;
const LOST_MS = 150;
const LOST_FRAMES = 5;
const LOUD_BELOW_PEAK_DB = 18;

/** Whether the voice went on after its pitch was lost, as it does in a creaky ending. Then the tune was only half heard. */
function endsUnheard(levels: readonly number[], track: F0Track, { to }: Run): boolean {
  const loud = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.98)] - LOUD_BELOW_PEAK_DB;
  const after = levels.slice(to + 1, to + 1 + LOST_MS / HOP_MS);
  return after.filter((level, i) => level > loud && track.st10[to + 1 + i] == null).length >= LOST_FRAMES;
}

/**
 * Whether the first pair was said with two different tunes, in the right direction. It does not judge how good they were.
 * Cantonese goes from a level word to a rising one, and Mandarin from a level word to a falling one.
 * A "no" pulls the learner's level down, so it takes two whole words, both heard to the end, that moved alike or backwards.
 */
export function copiedPair(pcm: Float32Array, sampleRate: number, lane: StarterLanguage, track: F0Track = trackF0(pcm, sampleRate)): Copied {
  const words = twoWords(track);
  if (!words) return "unasked";
  const [first, second] = words.map((word) => moved(track, word));
  const change = lane === "cantonese" ? second - first : first - second;
  if (change >= DIFFERENT_ST) return "yes";
  const [low, high] = words.map((word) => heightOf(track, word)).sort((a, b) => a - b);
  const apart = (words[1].from - words[0].to) * track.stepMs > JOINED_MS;
  const whole = words.every((word) => (word.to - word.from) * track.stepMs >= CLEAR_WORD_MS);
  const levels = loudness(pcm, sampleRate);
  if (change > SAME_ST || high - low >= FAR_ST || !apart || !whole || words.some((word) => endsUnheard(levels, track, word))) return "unasked";
  return "no";
}

export const voicedHz = ({ st10, refHz }: F0Track): number[] =>
  st10.flatMap((value) => (value === null ? [] : [refHz * 2 ** (value / 120)]));

export function voiceRefOf(samples: readonly number[]): VoiceRef | null {
  const sorted = samples.filter((hz) => hz >= 50 && hz <= 700).sort((a, b) => a - b);
  if (sorted.length < 10) return null;
  const at = (share: number) => Math.round(sorted[Math.round(share * (sorted.length - 1))]);
  return { medianHz: at(0.5), p10Hz: at(0.1), p90Hz: at(0.9) };
}
