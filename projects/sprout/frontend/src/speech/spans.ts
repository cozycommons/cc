import type { AsrScore, SpeechTarget } from "../../../src/contracts/speech.ts";
import type { LaneType } from "../../../src/contracts/watch.ts";
import type { F0Track, Span } from "../pitch";
import { toneInfo } from "../tone/palette";

const FRAME_MS = 20;
const LEVEL_ST = 1.7;
const LONGEST = 3;
const DURATION_WEIGHT = 1.2;
const FIT_WEIGHT = 0.6;
const GAP_BONUS = 0.8;
const UNVOICED_PENALTY = 4;

function resample(track: F0Track): (number | null)[] {
  const step = FRAME_MS / track.stepMs;
  return Array.from({ length: Math.floor(track.st10.length / step) }, (_, i) => {
    const value = track.st10[Math.floor(i * step)];
    return value === null ? null : value / 10;
  });
}

export function segmentSyllables(
  track: F0Track,
  lane: LaneType,
  syllables: readonly { tone: number }[],
  pacedLike?: readonly (Span | null)[],
): (Span | null)[] {
  const frames = resample(track);
  const first = frames.findIndex((value) => value !== null);
  const last = frames.findLastIndex((value) => value !== null);
  const count = syllables.length;
  const length = last - first + 1;
  if (first === -1 || length < count * 2) return syllables.map(() => null);

  const sums = { n: [0], x: [0], xx: [0], t: [0], tt: [0], xt: [0] };
  for (let i = 0; i < length; i++) {
    const value = frames[first + i];
    const on = value === null ? 0 : 1;
    const x = value ?? 0;
    const add = { n: on, x, xx: x * x, t: on * i, tt: on * i * i, xt: x * i };
    for (const key of Object.keys(add) as (keyof typeof add)[]) sums[key].push(sums[key][i] + add[key]);
  }
  const over = (key: keyof typeof sums, from: number, to: number) => sums[key][to] - sums[key][from];

  const levels = syllables.map(({ tone }) => {
    const chao = toneInfo(lane, tone)?.chao ?? [3];
    return [(chao[0] - 3) * LEVEL_ST, (chao[chao.length - 1] - 3) * LEVEL_ST];
  });
  const lineMiddle = levels.flat().reduce((sum, level) => sum + level, 0) / (2 * count);
  const heard = over("x", 0, length) / over("n", 0, length);
  const known = (pacedLike ?? []).flatMap((span) => (span ? [span.endMs - span.startMs] : []));
  const usual = known.length > 0 ? known.reduce((sum, ms) => sum + ms, 0) / known.length : 1;
  const pace = syllables.map((_, i) => {
    const span = pacedLike?.[i];
    return Math.max(0.6, Math.min(1.8, span ? (span.endMs - span.startMs) / usual : 1));
  });
  const total = pace.reduce((sum, share) => sum + share, 0);
  const expected = pace.map((share) => (share / total) * length);

  const cost = (index: number, from: number, to: number) => {
    const size = to - from;
    const duration = DURATION_WEIGHT * Math.log(size / expected[index]) ** 2;
    const n = over("n", from, to);
    if (n < 2) return duration + UNVOICED_PENALTY;
    const [start, end] = levels[index];
    const slope = size > 1 ? (end - start) / (size - 1) : 0;
    const base = start - lineMiddle + heard - slope * from;
    const [x, xx, t, tt, xt] = (["x", "xx", "t", "tt", "xt"] as const).map((key) => over(key, from, to));
    const error = xx - 2 * base * x - 2 * slope * xt + n * base * base + 2 * base * slope * t + slope * slope * tt;
    const gap = from > 0 && frames[first + from - 1] === null ? GAP_BONUS : 0;
    return duration + FIT_WEIGHT * Math.min(4, Math.sqrt(Math.max(0, error / n))) - gap;
  };

  const best = Array.from({ length: count + 1 }, () => new Float64Array(length + 1).fill(Infinity));
  const cut = Array.from({ length: count + 1 }, () => new Int32Array(length + 1));
  best[0][0] = 0;
  for (let k = 1; k <= count; k++) {
    const longest = Math.ceil(expected[k - 1] * LONGEST);
    for (let to = k; to <= length; to++) {
      for (let from = Math.max(k - 1, to - longest); from < to; from++) {
        if (best[k - 1][from] === Infinity) continue;
        const total = best[k - 1][from] + cost(k - 1, from, to);
        if (total < best[k][to]) {
          best[k][to] = total;
          cut[k][to] = from;
        }
      }
    }
  }
  if (best[count][length] === Infinity) return syllables.map(() => null);

  const spans: Span[] = [];
  for (let k = count, to = length; k > 0; to = cut[k][to], k--) {
    spans.unshift({ startMs: (first + cut[k][to]) * FRAME_MS, endMs: (first + to) * FRAME_MS });
  }
  return spans;
}

export function spansFromAsr(asr: AsrScore, target: SpeechTarget, track: F0Track): (Span | null)[] {
  const rows = target.syllables.map((_, index) => asr.syllables.find((row) => row.index === index));
  const longest = 450;
  const lastVoicedMs = (track.st10.findLastIndex((value) => value !== null) + 1) * track.stepMs;
  return rows.map((row, index) => {
    if (!row || row.match === "missed" || row.startMs === null) return null;
    const startMs = row.startMs;
    const next = rows.slice(index + 1).find((later) => later?.startMs != null && later.startMs > startMs)?.startMs;
    const endMs = row.endMs ?? Math.min(next ?? Math.max(lastVoicedMs, startMs), startMs + longest);
    return endMs > startMs ? { startMs, endMs } : null;
  });
}

export function timedSpans(syllables: readonly { startMs?: number; endMs?: number }[]): Span[] | null {
  const spans = syllables.flatMap(({ startMs, endMs }) =>
    startMs !== undefined && endMs !== undefined && endMs > startMs ? [{ startMs, endMs }] : [],
  );
  return spans.length > 0 && spans.length === syllables.length ? spans : null;
}
