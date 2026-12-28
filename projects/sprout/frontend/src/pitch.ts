import { CONTOUR_POINTS, type ContourScore, type SpeechTarget, type Strictness } from "../../src/contracts/speech.ts";
import type { ScoredLanguage } from "./languages";
import type { VoiceRef } from "../../src/contracts/words.ts";
import { toneInfo, tones } from "./tone/palette";

export type PitchPoint = {
  t: number;
  level: number;
  hz: number;
};

export type ToneTargetSlice = {
  char: string;
  reading: string;
  tone: number;
  start: number;
  end: number;
};

export type SyllableTip = {
  char: string;
  reading: string;
  tone: number;
  status: "aligned" | "high" | "low" | "flat";
  message: string;
};

const MIN_HZ = 70;
const MAX_HZ = 700;
const YIN_DIP = 0.15;
const YIN_VOICED = 0.3;

function yinHz(samples: Float32Array, start: number, window: number, sampleRate: number): number | null {
  const minLag = Math.max(2, Math.floor(sampleRate / MAX_HZ));
  const maxLag = Math.ceil(sampleRate / MIN_HZ);
  if (start < 0 || start + window + maxLag + 1 > samples.length) return null;

  const normalized = new Float32Array(maxLag + 2);
  normalized[0] = 1;
  let running = 0;
  for (let lag = 1; lag <= maxLag + 1; lag++) {
    let sum = 0;
    for (let i = start; i < start + window; i++) {
      const d = samples[i] - samples[i + lag];
      sum += d * d;
    }
    running += sum;
    normalized[lag] = running > 0 ? (sum * lag) / running : 1;
  }

  let best = minLag;
  for (let lag = minLag; lag <= maxLag; lag++) {
    if (normalized[lag] < YIN_DIP) {
      best = lag;
      while (best < maxLag && normalized[best + 1] < normalized[best]) best++;
      break;
    }
    if (normalized[lag] < normalized[best]) best = lag;
  }
  if (normalized[best] > YIN_VOICED) return null;

  const before = normalized[best - 1];
  const after = normalized[best + 1];
  const curve = before - 2 * normalized[best] + after;
  const shift = curve > 0 ? Math.max(-0.5, Math.min(0.5, (before - after) / (2 * curve))) : 0;
  const hz = sampleRate / (best + shift);
  return hz >= MIN_HZ && hz <= MAX_HZ ? hz : null;
}

function rmsOf(samples: Float32Array, start: number, end: number): number {
  let energy = 0;
  for (let i = start; i < end; i++) energy += samples[i] * samples[i];
  return Math.sqrt(energy / Math.max(1, end - start));
}

export function detectPitchHz(frame: Float32Array, sampleRate: number): number | null {
  if (rmsOf(frame, 0, frame.length) < 0.012) return null;
  const maxLag = Math.ceil(sampleRate / MIN_HZ);
  return yinHz(frame, 0, Math.min(maxLag, frame.length - maxLag - 1), sampleRate);
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function normalizePitchTrack(samples: { t: number; hz: number }[]): PitchPoint[] {
  if (samples.length < 3) return [];
  const cleaned: { t: number; hz: number }[] = [];
  for (let i = 0; i < samples.length; i++) {
    const window = [
      samples[Math.max(0, i - 1)].hz,
      samples[i].hz,
      samples[Math.min(samples.length - 1, i + 1)].hz,
    ];
    cleaned.push({ t: samples[i].t, hz: median(window) });
  }
  const medHz = median(cleaned.map((s) => s.hz));
  if (medHz <= 0) return [];

  const tMin = cleaned[0].t;
  const tSpan = Math.max(0.05, cleaned[cleaned.length - 1].t - tMin);
  return cleaned.map((s) => {
    const semitones = 12 * Math.log2(s.hz / medHz);
    const level = Math.max(6, Math.min(94, 52 + semitones * 5.6));
    return {
      t: (s.t - tMin) / tSpan,
      level,
      hz: Math.round(s.hz),
    };
  });
}

export function computeRmsLevel(frame: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  const rms = Math.sqrt(sum / Math.max(1, frame.length));
  return Math.round(Math.min(100, Math.max(0, rms * 320)));
}

export function toneContourTargets(
  units: [string, string][],
  lane: ScoredLanguage,
): ToneTargetSlice[] {
  const cantoMap: Record<number, [number, number]> = {
    1: [84, 84],
    2: [36, 82],
    3: [56, 56],
    4: [24, 14],
    5: [24, 48],
    6: [34, 34],
  };
  const mandoMap: Record<number, [number, number]> = {
    1: [84, 84],
    2: [42, 82],
    3: [30, 20],
    4: [84, 22],
    5: [48, 48],
  };
  const out: ToneTargetSlice[] = [];
  const read = units.flatMap(([char, reading]) => (reading ? [{ char, reading, tone: toneOf(reading) }] : []));
  read.forEach(({ char, reading, tone }, i) => {
    const spoken = lane === "mandarin" && tone === 3 && read[i + 1]?.tone === 3 ? 2 : tone;
    const [start, end] = (lane === "cantonese" ? cantoMap[tone] : mandoMap[spoken]) ?? [50, 50];
    out.push({ char, reading, tone, start, end });
  });
  return out;
}

function toneOf(reading: string): number {
  const digit = reading.match(/([1-6])$/);
  return digit ? Number(digit[1]) : inferMandarinTone(reading);
}

function inferMandarinTone(syllable: string): number {
  if (/[āēīōūǖ]/.test(syllable)) return 1;
  if (/[áéíóúǘ]/.test(syllable)) return 2;
  if (/[ǎěǐǒǔǚ]/.test(syllable)) return 3;
  if (/[àèìòùǜ]/.test(syllable)) return 4;
  return 5;
}

const NEARBY = 0.35;
const NEARBY_SHIFTS = [0, -NEARBY / 2, NEARBY / 2, -NEARBY, NEARBY];
const FLAT_LEVELS = 6;

/** The furthest the voice travels one way, up for a positive direction, however briefly it takes. */
function greatestMove(levels: readonly number[], direction: number): number {
  let [from, moved] = [Infinity, 0];
  for (const level of levels) {
    from = Math.min(from, level * direction);
    moved = Math.max(moved, level * direction - from);
  }
  return moved;
}

export function diagnoseSyllableTones(
  userTrack: PitchPoint[],
  targets: ToneTargetSlice[],
): SyllableTip[] {
  if (userTrack.length < 5 || targets.length === 0) return [];
  const step = 1 / targets.length;
  const levelsIn = (from: number, to: number) => userTrack.filter((p) => p.t >= from && p.t <= to).map((p) => p.level);
  const said = targets.map((target, i) => {
    const points = levelsIn(i * step, (i + 1) * step);
    if (!points.length) return null;
    // Syllables are rarely equally long, so a syllable may sit anywhere near its even share of the phrase.
    const nearby = NEARBY_SHIFTS.map((shift) => levelsIn((i + shift) * step, (i + shift + 1) * step)).filter((near) => near.length > 0);
    return {
      level: mean(points),
      wanted: (target.start + target.end) / 2,
      nearby: nearby.map(mean),
      moved: greatestMove(levelsIn((i - NEARBY) * step, (i + 1 + NEARBY) * step), Math.sign(target.end - target.start)),
    };
  });
  // Voices differ in height and range, so the targets are fitted to this phrase before any syllable is judged.
  const heard = said.filter((syllable) => syllable !== null);
  const [levels, wants] = [mean(heard.map(({ level }) => level)), mean(heard.map(({ wanted }) => wanted))];
  const spread = heard.reduce((sum, { wanted }) => sum + (wanted - wants) ** 2, 0);
  const together = heard.reduce((sum, { level, wanted }) => sum + (level - levels) * (wanted - wants), 0);
  const range = spread > 0 ? Math.max(0.5, Math.min(1.1, together / spread)) : 1;
  const own = median(heard.map(({ level, wanted }) => level - range * wanted));

  const tips: SyllableTip[] = [];
  for (let i = 0; i < targets.length; i++) {
    const syllable = said[i];
    if (!syllable) continue;
    const { char, reading, tone, start, end } = targets[i];
    const wanted = end - start;
    if (Math.abs(wanted) >= 20 && syllable.moved < FLAT_LEVELS) {
      tips.push({
        char,
        reading,
        tone,
        status: "flat",
        message: `${char} (${reading}, T${tone}) should ${wanted > 0 ? "rise" : "fall"}. Try moving your pitch ${wanted > 0 ? "up" : "down"}.`,
      });
      continue;
    }
    const delta = syllable.nearby.map((level) => level - range * syllable.wanted - own).reduce((best, off) => (Math.abs(off) < Math.abs(best) ? off : best));
    if (Math.abs(delta) >= 16) {
      const high = delta > 0;
      tips.push({
        char: targets[i].char,
        reading: targets[i].reading,
        tone: targets[i].tone,
        status: high ? "high" : "low",
        message: high
          ? `${targets[i].char} (${targets[i].reading}, T${targets[i].tone}) was slightly high. Try lowering your pitch.`
          : `${targets[i].char} (${targets[i].reading}, T${targets[i].tone}) was slightly low. Try raising your pitch.`,
      });
    }
  }
  return tips.slice(0, 2);
}

export interface F0Track {
  stepMs: number;
  refHz: number;
  st10: readonly (number | null)[];
}

export interface Span {
  startMs: number;
  endMs: number;
}

const HOP_MS = 10;
const WINDOW_MS = 24;
const OCTAVE = 12;
const semitones = (hz: number, refHz: number) => 12 * Math.log2(hz / refHz);

function repairOctaves(hz: (number | null)[]): (number | null)[] {
  return hz.map((value, i) => {
    if (value === null) return null;
    const around = hz.slice(Math.max(0, i - 12), i + 13).filter((v): v is number => v !== null);
    const jump = semitones(value, median(around));
    if (Math.abs(jump) < 8) return value;
    const shifted = jump > 0 ? value / 2 : value * 2;
    return Math.abs(jump) - OCTAVE < 4 && shifted >= MIN_HZ && shifted <= MAX_HZ ? shifted : null;
  });
}

function dropShortRuns(hz: (number | null)[], minFrames: number): (number | null)[] {
  const out = [...hz];
  for (let start = 0; start < out.length; ) {
    let end = start;
    while (end < out.length && out[end] !== null) end++;
    if (end > start && end - start < minFrames) out.fill(null, start, end);
    start = end + 1;
  }
  return out;
}

export function trackF0(pcm: Float32Array, sampleRate: number): F0Track {
  const hop = Math.round((sampleRate * HOP_MS) / 1000);
  const window = Math.round((sampleRate * WINDOW_MS) / 1000);
  const reach = window + Math.ceil(sampleRate / MIN_HZ);
  const frames = Math.floor(pcm.length / hop);
  const levels = Array.from({ length: frames }, (_, i) => rmsOf(pcm, i * hop, (i + 1) * hop));
  const loud = [...levels].sort((a, b) => a - b)[Math.floor(frames * 0.95)] ?? 0;
  const gate = Math.max(0.0015, loud * 0.06);

  const raw = levels.map((level, i) =>
    level < gate ? null : yinHz(pcm, Math.round(i * hop + hop / 2 - reach / 2), window, sampleRate),
  );
  const hz = dropShortRuns(repairOctaves(raw), 4);
  const refHz = median(hz.filter((value): value is number => value !== null));
  return {
    stepMs: HOP_MS,
    refHz,
    st10: hz.map((value) => (value === null ? null : Math.round(120 * Math.log2(value / refHz)))),
  };
}

const THRESHOLD_ST: Record<Strictness, number> = { gentle: 3.5, normal: 2.5, strict: 1.8 };
const LEVEL_ST: Record<ScoredLanguage, number> = { cantonese: 1.7, mandarin: 2 };
const EDGE_TRIM = 0.15;
const MIN_VOICED_MS = 40;
const MIN_VOICED_SHARE = 0.4;
const LINE_SYLLABLES = 4;
const DTW_BAND = 3;
const MONOTONE = { wantedSt: 4, share: 0.35 };
const SLOPE_WEIGHT = 0.5;
const OTHER_TONE_CLOSER_ST: Record<Strictness, number> = { gentle: Infinity, normal: 0.4, strict: 0.4 };
const CLEARLY_ANOTHER_TONE_ST = { withActor: 2.5, templateOnly: 3.3, slopeOnly: 5 };

type Contour = (number | null)[];
type Syllable = SpeechTarget["syllables"][number];

const voicedValues = (contour: Contour) => contour.filter((value): value is number => value !== null);
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

function framesIn(track: F0Track, span: Span): Contour {
  const trim = (span.endMs - span.startMs) * EDGE_TRIM;
  const from = (span.startMs + trim) / track.stepMs;
  const to = (span.endMs - trim) / track.stepMs;
  return track.st10.slice(Math.max(0, Math.floor(from)), Math.max(0, Math.ceil(to)));
}

function canJudge(track: F0Track, span: Span): boolean {
  const frames = framesIn(track, span);
  const voiced = voicedValues(frames).length;
  return voiced * track.stepMs >= MIN_VOICED_MS && voiced >= frames.length * MIN_VOICED_SHARE;
}

export function sampleContour(track: F0Track, span: Span): Contour | null {
  const frames = framesIn(track, span);
  if (voicedValues(frames).length < 2) return null;
  return Array.from({ length: CONTOUR_POINTS }, (_, i) => {
    const at = (i / (CONTOUR_POINTS - 1)) * (frames.length - 1);
    const left = frames[Math.floor(at)];
    const right = frames[Math.ceil(at)];
    if (left === null || right === null) return (at % 1 < 0.5 ? left : right) === null ? null : ((left ?? right) as number) / 10;
    return (left + (right - left) * (at % 1)) / 10;
  });
}

function toneShapes(lane: ScoredLanguage, syllables: readonly Syllable[], index: number, heritage: boolean): (readonly number[])[] {
  const { char, tone } = syllables[index];
  const shapes = [toneInfo(lane, tone)?.chao ?? []];
  const alsoTone = (other: number) => shapes.push(toneInfo(lane, other)?.chao ?? []);
  if (lane === "cantonese") {
    const merged: Record<number, number> = { 2: 5, 5: 2, 3: 6, 6: 3 };
    if (heritage && merged[tone]) alsoTone(merged[tone]);
    return shapes;
  }
  if (tone === 3) {
    shapes.push([2, 1]);
    if (syllables[index + 1]?.tone === 3) alsoTone(2);
  }
  if (char === "一" || char === "不") [2, 4].forEach(alsoTone);
  return shapes;
}

function shapeContour(chao: readonly number[], levelSt: number): number[] {
  return Array.from({ length: CONTOUR_POINTS }, (_, i) => {
    const at = (i / (CONTOUR_POINTS - 1)) * (chao.length - 1);
    const left = chao[Math.floor(at)];
    const right = chao[Math.ceil(at)];
    return (left + (right - left) * (at % 1) - 3) * levelSt;
  });
}

function otherShapes(lane: ScoredLanguage, own: readonly number[][], levelSt: number): number[][] {
  return tones[lane]
    .filter(({ chao }) => chao.length > 1)
    .map(({ chao }) => shapeContour(chao, levelSt))
    .filter((shape) => !own.some((mine) => mine.every((value, i) => value === shape[i])));
}

function rise(contour: Contour): number {
  const quarter = CONTOUR_POINTS / 4;
  const values = voicedValues(contour);
  const ends = Math.max(1, Math.min(quarter, Math.floor(values.length / 2)));
  return mean(values.slice(-ends)) - mean(values.slice(0, ends));
}

function shapeDistance(a: Contour, b: Contour): number {
  const [left, right] = [a, b].map((contour) => {
    const middle = mean(voicedValues(contour));
    return contour.map((value) => (value === null ? null : value - middle));
  });
  const size = CONTOUR_POINTS;
  const cost = Array.from({ length: size + 1 }, () => Array.from({ length: size + 1 }, () => Infinity));
  const steps = Array.from({ length: size + 1 }, () => Array.from({ length: size + 1 }, () => 0));
  cost[0][0] = 0;
  for (let i = 1; i <= size; i++) {
    for (let j = Math.max(1, i - DTW_BAND); j <= Math.min(size, i + DTW_BAND); j++) {
      const l = left[i - 1];
      const r = right[j - 1];
      const known = l !== null && r !== null;
      const [pi, pj] = [[i - 1, j - 1], [i - 1, j], [i, j - 1]].reduce((best, option) =>
        cost[option[0]][option[1]] < cost[best[0]][best[1]] ? option : best,
      );
      cost[i][j] = cost[pi][pj] + (known ? Math.abs(l - r) : 0);
      steps[i][j] = steps[pi][pj] + (known ? 1 : 0);
    }
  }
  return steps[size][size] > 0 ? cost[size][size] / steps[size][size] : 0;
}

function compareContours(said: Contour, reference: Contour, heightKnown: boolean) {
  const heightSt = mean(voicedValues(said)) - mean(voicedValues(reference));
  const slopeSt = rise(said) - rise(reference);
  const placed = heightKnown ? Math.hypot(heightSt, SLOPE_WEIGHT * slopeSt) : Math.abs(slopeSt);
  return { heightSt, slopeSt, distance: Math.max(placed, shapeDistance(said, reference)) };
}

const shiftBy = (contour: Contour, by: number): Contour => contour.map((value) => (value === null ? null : value - by));

function pitchSpan(contours: readonly (Contour | null)[]): number {
  const values = contours.flatMap((contour) => (contour ? voicedValues(contour) : [])).sort((a, b) => a - b);
  return values.length === 0 ? 0 : values[Math.floor(values.length * 0.9)] - values[Math.floor(values.length * 0.1)];
}

export interface NativeContour {
  track: F0Track;
  spans: readonly (Span | null)[];
}

export function scoreContour(
  user: F0Track,
  spans: readonly (Span | null)[],
  target: SpeechTarget,
  native: NativeContour | null,
  voice: VoiceRef | null,
): ContourScore {
  const { lane, syllables, strictness, heritageTolerance } = target;
  const contours = (track: F0Track, at: readonly (Span | null)[]) =>
    syllables.map((_, i) => {
      const span = at[i];
      return span && canJudge(track, span) ? sampleContour(track, span) : null;
    });
  const learner = contours(user, spans);
  const actor = native ? contours(native.track, native.spans) : syllables.map(() => null);

  const range = voice ? semitones(voice.p90Hz, voice.p10Hz) / 4 : 0;
  const levelSt = range > 0 ? Math.max(1.3, Math.min(2.6, range)) : LEVEL_ST[lane];
  const shapes = syllables.map((_, i) =>
    toneShapes(lane, syllables, i, heritageTolerance).filter((chao) => chao.length > 1).map((chao) => shapeContour(chao, levelSt)),
  );
  const fromTemplate = (contours: readonly (Contour | null)[]) => {
    const gaps = contours.flatMap((contour, i) =>
      contour && shapes[i].length > 0 ? [mean(voicedValues(contour)) - mean(shapes[i][0])] : [],
    );
    return { count: gaps.length, offset: median(gaps) };
  };

  const line = fromTemplate(learner);
  const useLine = line.count >= LINE_SYLLABLES;
  const heightKnown = useLine || voice !== null;
  const learnerOffset = useLine || !voice || user.refHz <= 0 ? line.offset : semitones(voice.medianHz, user.refHz);
  const wantedSpan = pitchSpan(shapes.map((options, i) => (learner[i] ? (options[0] ?? null) : null)));
  const isMonotone = useLine && wantedSpan >= MONOTONE.wantedSt && pitchSpan(learner) < wantedSpan * MONOTONE.share;
  const actorOffset = fromTemplate(actor).offset;

  return {
    turnId: target.turnId,
    syllables: syllables.map((_, index) => {
      const spoken = learner[index];
      const sung = actor[index];
      const said = spoken && shiftBy(spoken, learnerOffset);
      const references: { reference: "canonical" | "actor"; contour: Contour }[] = [
        ...shapes[index].map((contour) => ({ reference: "canonical" as const, contour })),
        ...(sung ? [{ reference: "actor" as const, contour: shiftBy(sung, actorOffset) }] : []),
      ];
      const none = Array.from({ length: CONTOUR_POINTS }, () => null);
      if (!said || references.length === 0) {
        const span = spans[index];
        const glimpse = span && sampleContour(user, span);
        const shown = references.find(({ reference }) => reference === "actor") ?? references[0];
        return {
          index,
          match: "unclear" as const,
          reference: shown?.reference ?? null,
          heightSt: null,
          slopeSt: null,
          learnerSt: said ?? (glimpse ? shiftBy(glimpse, learnerOffset) : none),
          referenceSt: shown?.contour ?? none,
        };
      }
      const [best] = references
        .map(({ reference, contour }) => ({ reference, contour, ...compareContours(said, contour, heightKnown) }))
        .sort((a, b) => a.distance - b.distance);
      const nearestOther = Math.min(
        ...otherShapes(lane, shapes[index], levelSt).map((contour) => compareContours(said, contour, heightKnown).distance),
      );
      const margin = CLEARLY_ANOTHER_TONE_ST[!heightKnown ? "slopeOnly" : sung ? "withActor" : "templateOnly"];
      const isOwnTone = best.distance <= nearestOther + OTHER_TONE_CLOSER_ST[strictness];
      const isWrong = shapes[index].length > 0 && (isMonotone || best.distance - nearestOther > margin);
      return {
        index,
        match: best.distance <= THRESHOLD_ST[strictness] && isOwnTone ? "match" : isWrong ? "off" : "unclear",
        reference: best.reference,
        heightSt: heightKnown ? best.heightSt : null,
        slopeSt: best.slopeSt,
        learnerSt: heightKnown ? said : shiftBy(said, best.heightSt),
        referenceSt: best.contour,
      };
    }),
  };
}
