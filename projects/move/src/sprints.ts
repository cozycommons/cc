export const DISTANCES = [40, 60, 100, 200] as const;
export type Distance = (typeof DISTANCES)[number];
export type Goal = "faster" | "fitter";
export const MAX_REPS = 12;
export const REST_STEP = 30;
export const MAX_REST = 15 * 60;

// Starting points from common coaching practice, which the runner can change. Rest is in seconds.
const PLANS: Record<Goal, Record<Distance, [reps: number, rest: number]>> = {
  faster: { 40: [4, 240], 60: [4, 300], 100: [3, 480], 200: [2, 720] },
  fitter: { 40: [8, 90], 60: [6, 120], 100: [6, 180], 200: [4, 300] },
};
export const planFor = (goal: Goal, distance: Distance) => {
  const [reps, rest] = PLANS[goal][distance];
  return { reps, rest };
};

// No human covers the distance sooner than this, so an earlier tap is a bump and not a finish.
export const fastestPossible = (distance: number) => Math.round(distance / 10.6 * 1000);

export const seconds = (ms: number) => (ms / 1000).toFixed(2);
export const clock = (total: number) => `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
