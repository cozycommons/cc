export type FsrsRating = 1 | 2 | 3 | 4;

export interface FsrsState {
  stability: number;
  difficulty: number;
  reps: number;
  lapses: number;
  due_at: number;
}

const DAY_MS = 86_400_000;
const HINT_FACTOR = 0.6;

export const KNOWN_REPS = 3;

export function scheduleFsrs(
  current: Pick<FsrsState, "stability" | "difficulty" | "reps" | "lapses">,
  rating: FsrsRating,
  nowMs: number,
  options: { hint?: boolean } = {},
): FsrsState & { interval_days: number } {
  let stability = Math.max(0.25, current.stability || 1.0);
  let difficulty = Math.min(10, Math.max(1, current.difficulty || 5.0));
  let reps = current.reps || 0;
  let lapses = current.lapses || 0;

  if (rating === 1) {
    lapses += 1;
    reps = 0;
    stability = Math.max(0.25, stability * 0.45);
    difficulty = Math.min(10, difficulty + 0.8);
    const intervalDays = 0.01;
    return {
      stability: round2(stability),
      difficulty: round2(difficulty),
      reps,
      lapses,
      due_at: nowMs + Math.round(intervalDays * DAY_MS),
      interval_days: round2(intervalDays),
    };
  }

  reps += 1;
  const mult = rating === 2 ? 1.2 : rating === 3 ? 2.1 : 3.0;
  const diffFactor = 1.15 - (difficulty - 1) * 0.04;
  stability =
    reps === 1
      ? rating === 2
        ? 0.5
        : rating === 3
          ? 1.0
          : 2.5
      : Math.min(365, Math.max(0.5, stability * mult * diffFactor));

  difficulty = Math.min(
    10,
    Math.max(1, difficulty + (rating === 2 ? 0.25 : rating === 3 ? -0.1 : -0.45)),
  );

  const hinted = options.hint === true;
  const intervalDays = Math.max(0.25, stability) * (hinted ? HINT_FACTOR : 1);
  return {
    stability: round2(hinted ? stability * HINT_FACTOR : stability),
    difficulty: round2(difficulty),
    reps: hinted ? current.reps || 0 : reps,
    lapses,
    due_at: nowMs + Math.round(intervalDays * DAY_MS),
    interval_days: round2(intervalDays),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
