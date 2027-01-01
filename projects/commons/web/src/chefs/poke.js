// One thermometer reading says more about a cook than the plan does. Before it goes in, the heat,
// the shape and the thickness could all be a bit off, so we simulate many possible cooks. Each
// reading ("poke") rules out the ones that don't match, and the rest say when it will be ready.

export const SAMPLE_MIN = 0.5;
const PROBE_C = 2; // how far a reading can be off: the thermometer, and a tip that missed the middle

// `count` points spread evenly over [0, 1)³, the same ones every time (Roberts' R3 sequence).
export const spread = (count) => Array.from({ length: count }, (_, i) =>
  [0.8191725134, 0.6710436067, 0.5497004779].map((step) => (0.5 + (i + 1) * step) % 1));

// A thickness read off a ruler or a finger, up to 8 % out either way.
export const misread = (mm, u) => mm * (0.92 + 0.16 * u);

// A curve is one cook: every SAMPLE_MIN, the temperature of each layer from the center out, in °C.
export function layersAt(curve, minute) {
  const x = Math.min(Math.max(0, minute / SAMPLE_MIN), curve.length - 1);
  const i = Math.min(Math.floor(x), curve.length - 2);
  return curve[i].map((c, layer) => c + (curve[i + 1][layer] - c) * (x - i));
}

function minuteAt(curve, goalC) {
  const i = curve.findIndex(([core]) => core >= goalC);
  if (i <= 0) return i * (1 - curve.length) * SAMPLE_MIN; // at the start, or never: the end of the curve
  const [[before], [after]] = [curve[i - 1], curve[i]];
  return (i - 1 + (goalC - before) / (after - before)) * SAMPLE_MIN;
}

// When the center reaches `goalC`, in minutes since the start: 8 in 10 of the cooks that fit the
// pokes ([minute, °C]) land between `low` and `high`. `odd` means none of them fits.
export function estimate(curves, pokes, goalC) {
  const misses = curves.map((curve) => pokes.reduce((sum, [minute, c]) => sum + ((layersAt(curve, minute)[0] - c) / PROBE_C) ** 2, 0));
  const best = Math.min(...misses);
  const cooks = curves.map((curve, i) => ({ curve, minute: minuteAt(curve, goalC), weight: Math.exp((best - misses[i]) / 2) }))
    .sort((a, b) => a.minute - b.minute);
  const total = cooks.reduce((sum, cook) => sum + cook.weight, 0);
  const quantile = (share) => {
    let sum = 0;
    return cooks.find((cook) => (sum += cook.weight) >= share * total) ?? cooks.at(-1);
  };
  const middle = quantile(0.5);
  return { low: quantile(0.1).minute, likely: middle.minute, high: quantile(0.9).minute, curve: middle.curve,
    odd: best > 9 * pokes.length };
}
