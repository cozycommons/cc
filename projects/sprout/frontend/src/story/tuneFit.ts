import type { F0Track } from "../pitch";

/** Pitch in semitones, one value for every second step of the track. */
type Heard = readonly (number | null)[];

/** How each Mandarin tone moves inside a sentence, on the usual five steps. Neutral tones are not told apart. */
const MOVES: Record<number, readonly (readonly number[])[]> = {
  1: [[5, 5]],
  2: [[3, 5], [2.5, 2.5, 4.5]],
  3: [[2.5, 1.5], [2, 1, 2]],
  4: [[5, 2], [4.5, 1]],
  5: [[3, 3]],
};
const STEP_ST = [1.6, 2.2, 2.8];
const HEIGHTS_ST = [-4, -3, -2, -1, 0, 1, 2, 3, 4];
const MOST_OFF_ST = 6;
const SHORTEST = 0.4;
const LONGEST = 2;
const FEWEST = 10;
/** A cut between two syllables is likely where the voice stops for a consonant. */
const PAUSE_BONUS = 4;
const LENGTH_WEIGHT = 0.5;

/** A third tone before another third tone may rise. Learners do either, and both count. */
function waysToSay(tones: readonly number[]): number[][] {
  return tones.reduce<number[][]>(
    (ways, tone, i) =>
      ways.flatMap((way) => (tone === 3 && tones[i + 1] === 3 ? [[...way, 2], [...way, 3]] : [[...way, tone]])),
    [[]],
  );
}

function leastOff(heard: Heard, tones: readonly number[], step: number, height: number): number {
  const size = heard.length;
  const usual = size / tones.length;
  let best = new Float64Array(size + 1).fill(Infinity);
  best[0] = 0;
  for (const tone of tones) {
    const next = new Float64Array(size + 1).fill(Infinity);
    for (let from = 0; from < size; from++) {
      if (best[from] === Infinity) continue;
      for (let to = from + Math.max(3, Math.ceil(usual * SHORTEST)); to <= Math.min(size, from + Math.ceil(usual * LONGEST)); to++) {
        const off = Math.min(
          ...(MOVES[tone] ?? MOVES[5]).map((move) => {
            let sum = 0;
            for (let at = from; at < to; at++) {
              const value = heard[at];
              if (value === null) continue;
              const along = ((at - from) / Math.max(1, to - from - 1)) * (move.length - 1);
              const left = Math.floor(along);
              const level = move[left] + ((move[left + 1] ?? move[left]) - move[left]) * (along - left);
              sum += Math.min(MOST_OFF_ST, Math.abs(value - height - (level - 3) * step));
            }
            return sum;
          }),
        );
        const paused = heard[to - 1] === null && heard[to - 2] === null && heard[to] != null;
        const total = best[from] + off + usual * LENGTH_WEIGHT * Math.log((to - from) / usual) ** 2 - (paused ? PAUSE_BONUS : 0);
        if (total < next[to]) next[to] = total;
      }
    }
    best = next;
  }
  return best[size] / size;
}

/**
 * How far a whole line is from being sung on these tones, in semitones. The voice may sit anywhere and move as
 * widely as it likes, and the syllables may fall wherever they fit best. Null when there is too little voice.
 */
export function tuneFit(track: F0Track, tones: readonly number[]): number | null {
  const all: Heard = track.st10.filter((_, i) => i % 2 === 0).map((value) => (value === null ? null : value / 10));
  const heard = all.slice(all.findIndex((value) => value !== null), all.findLastIndex((value) => value !== null) + 1);
  const voiced = heard.filter((value) => value !== null).sort((a, b) => a - b);
  if (voiced.length < FEWEST) return null;
  const middle = voiced[Math.floor(voiced.length / 2)];
  return Math.min(
    ...waysToSay(tones).flatMap((way) =>
      STEP_ST.flatMap((step) => HEIGHTS_ST.map((height) => leastOff(heard, way, step, middle + height))),
    ),
  );
}
