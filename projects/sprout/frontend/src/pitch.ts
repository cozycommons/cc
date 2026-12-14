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
  status: "aligned" | "high" | "low";
  message: string;
};

export function detectPitchHz(frame: Float32Array, sampleRate: number): number | null {
  const n = frame.length;
  let energy = 0;
  for (let i = 0; i < n; i++) energy += frame[i] * frame[i];
  const rms = Math.sqrt(energy / n);
  if (rms < 0.012) return null;

  const minLag = Math.max(16, Math.floor(sampleRate / 460));
  const maxLag = Math.min(Math.floor(n / 2), Math.floor(sampleRate / 72));
  if (maxLag <= minLag + 2) return null;

  const diff = new Float32Array(maxLag + 1);
  for (let tau = minLag; tau <= maxLag; tau++) {
    let sum = 0;
    for (let i = 0; i < maxLag; i++) {
      const d = frame[i] - frame[i + tau];
      sum += d * d;
    }
    diff[tau] = sum;
  }

  let running = 0;
  let bestTau = -1;
  let bestVal = 1;
  const threshold = 0.16;
  for (let tau = minLag; tau <= maxLag; tau++) {
    running += diff[tau];
    const cmnd = running > 0 ? (diff[tau] * (tau - minLag + 1)) / running : 1;
    if (cmnd < threshold) {
      let localTau = tau;
      let localVal = cmnd;
      while (localTau + 1 <= maxLag) {
        const nextRunning = running + diff[localTau + 1];
        const nextCmnd =
          nextRunning > 0 ? (diff[localTau + 1] * (localTau - minLag + 2)) / nextRunning : 1;
        if (nextCmnd < localVal) {
          localVal = nextCmnd;
          localTau++;
          running = nextRunning;
        } else {
          break;
        }
      }
      bestTau = localTau;
      bestVal = localVal;
      break;
    }
    if (cmnd < bestVal) {
      bestVal = cmnd;
      bestTau = tau;
    }
  }

  if (bestTau < minLag || bestVal > 0.28) return null;
  const hz = sampleRate / bestTau;
  return hz >= 72 && hz <= 460 ? hz : null;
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
  lane: "cantonese" | "mandarin",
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
  for (const [char, reading] of units) {
    if (!reading) continue;
    const match = reading.match(/([1-6])$/);
    const tone = match ? Number(match[1]) : inferMandarinTone(reading);
    if (!tone) continue;
    const [start, end] = (lane === "cantonese" ? cantoMap[tone] : mandoMap[tone]) ?? [50, 50];
    out.push({ char, reading, tone, start, end });
  }
  return out;
}

function inferMandarinTone(syllable: string): number {
  if (/[āēīōūǖ]/.test(syllable)) return 1;
  if (/[áéíóúǘ]/.test(syllable)) return 2;
  if (/[ǎěǐǒǔǚ]/.test(syllable)) return 3;
  if (/[àèìòùǜ]/.test(syllable)) return 4;
  return 5;
}

export function diagnoseSyllableTones(
  userTrack: PitchPoint[],
  targets: ToneTargetSlice[],
): SyllableTip[] {
  if (userTrack.length < 5 || targets.length === 0) return [];
  const sliceMean = (track: PitchPoint[], t0: number, t1: number): number | null => {
    const pts = track.filter((p) => p.t >= t0 && p.t <= t1);
    if (!pts.length) return null;
    return pts.reduce((acc, p) => acc + p.level, 0) / pts.length;
  };

  const tips: SyllableTip[] = [];
  const step = 1 / targets.length;
  for (let i = 0; i < targets.length; i++) {
    const uMean = sliceMean(userTrack, i * step, (i + 1) * step);
    if (uMean === null) continue;
    const refMean = (targets[i].start + targets[i].end) / 2;
    const delta = uMean - refMean;
    if (Math.abs(delta) >= 16) {
      const high = delta > 0;
      tips.push({
        char: targets[i].char,
        reading: targets[i].reading,
        tone: targets[i].tone,
        status: high ? "high" : "low",
        message: high
          ? `${targets[i].char} (${targets[i].reading}, T${targets[i].tone}) sat slightly high — relax the pitch down a notch.`
          : `${targets[i].char} (${targets[i].reading}, T${targets[i].tone}) dipped slightly low — lift it a touch cleaner.`,
      });
    }
  }
  return tips.slice(0, 2);
}
