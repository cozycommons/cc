import { z } from 'zod';

const size = {
  shape: z.enum(['slab', 'cylinder']).default('slab'),
  thickness_mm: z.number().min(10).max(200),
  start_c: z.number().min(0).max(30),
  width_mm: z.number().min(20).max(400).nullish(),
  length_mm: z.number().min(20).max(600).nullish(),
  weight_g: z.number().min(100).max(10000).nullish(),
};
const oven = z.number().min(80).max(260);
const alpha = z.number().min(0.6).max(2.5).nullish();
const planInput = z.object({
  ...size, thickness_mm: size.thickness_mm.default(38), start_c: size.start_c.default(4),
  method: z.enum(['reverse_sear', 'roast']).default('reverse_sear'),
  target_c: z.number().min(45).max(63).default(54.5), oven_c: oven.default(121),
  fan: z.boolean().default(false), h: z.number().min(4).max(60).nullish(), alpha,
});
const tuneInput = z.object({ fan: z.boolean().default(false), alpha, cooks: z.array(z.object({
  ...size, oven_c: oven, readings: z.array(z.tuple([z.number().min(0).max(720), z.number().min(-5).max(100)])).min(3).max(720),
})).min(1).max(10) });

type Size = z.output<typeof tuneInput>['cooks'][number];
type Geometry = Pick<Size, 'shape' | 'thickness_mm' | 'start_c' | 'width_mm' | 'length_mm' | 'weight_g'>;
type Field = Float64Array;
type Part = { coefficient: number; fields: Field[] };

const STEPS = { oven: 15, sear: 1, rest: 10 };
const LIMIT = 12 * 3600;
const SEAR = 60;
const fill = (n: number, value: number) => new Float64Array(n).fill(value);
const sequence = (n: number, f: (i: number) => number) => Float64Array.from({ length: n }, (_, i) => f(i));

function round(value: number, step = 1) {
  const scaled = value / step;
  const low = Math.floor(scaled);
  return (scaled - low === 0.5 ? low + (low % 2) : Math.round(scaled)) * step;
}
const decimal = (value: number, digits: number) => Number(value.toFixed(digits));

class Axis {
  readonly r: Field;
  readonly dr: number;
  readonly volume: Field;
  readonly face: Field;
  readonly surface: number;
  readonly ones: Field;
  readonly factors = new Map<string, { w: Field; inv: Field; g: Field }>();

  constructor(radius: number, radial: number, n: number, private diffusivity: number) {
    this.dr = radius / (n - 1);
    this.r = sequence(n, (i) => i * this.dr);
    this.volume = this.r.map((r) => (Math.min(radius, r + this.dr / 2) ** (radial + 1)
      - Math.max(0, r - this.dr / 2) ** (radial + 1)) / (radial + 1));
    this.face = this.r.slice(0, -1).map((r) => Math.min(radius, r + this.dr / 2) ** radial);
    this.surface = radius ** radial;
    this.ones = fill(n, 1);
  }

  relax(field: Field, h: number, dt: number): Field {
    const key = `${h}:${dt}`;
    const n = field.length;
    let matrix = this.factors.get(key);
    if (!matrix) {
      const g = this.face.map((a) => this.diffusivity * dt * a / this.dr);
      const b = this.volume.map((v, i) => v + (g[i - 1] ?? 0) + (g[i] ?? 0));
      b[n - 1] += h * dt * this.surface * this.diffusivity / 0.46;
      const w = fill(n, 0);
      for (let i = 1; i < n; i++) {
        w[i] = -g[i - 1] / b[i - 1];
        b[i] += w[i] * g[i - 1];
      }
      matrix = { w, inv: b.map((x) => 1 / x), g };
      this.factors.set(key, matrix);
    }
    const { w, inv, g } = matrix;
    const out = new Float64Array(n);
    out[0] = this.volume[0] * field[0];
    for (let i = 1; i < n; i++) out[i] = this.volume[i] * field[i] - w[i] * out[i - 1];
    out[n - 1] *= inv[n - 1];
    for (let i = n - 2; i >= 0; i--) out[i] = (out[i] + g[i] * out[i + 1]) * inv[i];
    return out;
  }
}

function meat(input: Geometry, a: number | null | undefined) {
  const half = input.thickness_mm / 2000;
  const cylinder = input.shape === 'cylinder';
  let { width_mm: width, length_mm: length } = input;
  if (input.weight_g) {
    const volume = input.weight_g / 1000 / 1050 * 1e9;
    const area = volume / input.thickness_mm;
    if (cylinder) length ??= volume / (Math.PI * (input.thickness_mm / 2) ** 2);
    else if (width) length ??= area / width;
    else if (length) width = area / length;
    else { width = Math.sqrt(area / 1.3); length = width * 1.3; }
  }
  const diffusivity = a == null ? 1.2e-7 : a * 1e-7;
  const axes = [new Axis(half, Number(cylinder), 40, diffusivity)];
  if (!cylinder && width) axes.push(new Axis(width / 2000, 0, 20, diffusivity));
  if (length) axes.push(new Axis(length / 2000, 0, 20, diffusivity));
  return { half, width, length, start: input.start_c, axes };
}

type Meat = ReturnType<typeof meat>;

class Body {
  parts: Part[] = [];
  outside: number;
  temperature: Field;
  peak: Field;

  constructor(readonly meat: Meat) {
    this.outside = meat.start;
    this.temperature = fill(meat.axes[0].r.length, meat.start);
    this.peak = this.temperature.slice();
  }

  copy() {
    const out = new Body(this.meat);
    out.parts = this.parts.slice();
    out.outside = this.outside;
    out.temperature = this.temperature;
    out.peak = this.peak;
    return out;
  }

  get core() { return this.temperature[0]; }
  get surface() { return this.temperature[this.temperature.length - 1]; }

  step(outside: number, h: number, dt: number, side = h) {
    const { axes } = this.meat;
    if (outside !== this.outside) {
      this.parts.push({ coefficient: this.outside - outside, fields: axes.map((a) => a.ones) });
      this.outside = outside;
    }
    const next = fill(this.temperature.length, outside);
    this.parts = this.parts.map(({ coefficient, fields }) => {
      const relaxed = axes.map((axis, i) => axis.relax(fields[i], i === 0 ? h : side, dt));
      let gain = coefficient;
      for (let i = 1; i < relaxed.length; i++) gain *= relaxed[i][0];
      for (let i = 0; i < next.length; i++) next[i] += gain * relaxed[0][i];
      return { coefficient, fields: relaxed };
    });
    this.temperature = next;
    this.peak = this.peak.map((value, i) => Math.max(value, next[i]));
  }

  depthOver(limit: number) {
    const node = this.peak.findLastIndex((value) => value <= limit);
    const { half, axes: [axis] } = this.meat;
    return node < 0 ? half * 1000 : Math.max(0, (half - axis.r[node] - axis.dr / 2) * 1000);
  }
}

function ovenStep(body: Body, ovenC: number, h: number) {
  const start = body.meat.start;
  if (ovenC <= 70 || start >= 70) body.step(ovenC, h, STEPS.oven);
  else body.step(70, h * (ovenC - start) / (70 - start), STEPS.oven);
}

function finish(body: Body, sear: number) {
  for (let i = 0; i < sear; i++) body.step(100, 400, STEPS.sear, 0);
  let top = body.core, topAt = 0;
  const cores: [number, number][] = [[sear, top]];
  for (let t = sear + STEPS.rest; t <= sear + 3600; t += STEPS.rest) {
    body.step(22, 10, STEPS.rest);
    cores.push([t, body.core]);
    if (body.core > top) { top = body.core; topAt = t; }
    else if (t - topAt > 120) break;
  }
  const settled = cores.find(([, core]) => core >= top - 0.3)?.[0] ?? topAt;
  return { top, after: settled / 60, body };
}

function cook(steak: Meat, ovenC: number, h: number, target: number, sear: number) {
  const probe = new Body(steak);
  const states = [probe.copy()];
  for (let t = 0; t < LIMIT && probe.core < target; t += STEPS.oven) {
    ovenStep(probe, ovenC, h);
    states.push(probe.copy());
  }
  let lo = 0, hi = states.length - 1;
  const rested = (i: number) => finish(states[i].copy(), sear);
  const reached = rested(hi).top >= target;
  while (reached && lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rested(mid).top >= target) hi = mid;
    else lo = mid + 1;
  }
  return { ...rested(hi), elapsed: hi * STEPS.oven, pull: states[hi].core, reached, ovenC };
}

type Cook = ReturnType<typeof cook>;

function trace(steak: Meat, chosen: Cook, h: number, sear: number) {
  const body = new Body(steak);
  let t = 0, last = 0;
  const points: { min: number; phase: string; core: number; surface: number }[] = [];
  function record(phase: string, force = false) {
    if (force || t - last >= 60) {
      last = t;
      points.push({ min: decimal(t / 60, 2), phase, core: decimal(body.core, 2), surface: decimal(body.surface, 2) });
    }
  }
  record('oven', true);
  while (t < chosen.elapsed) {
    ovenStep(body, chosen.ovenC, h);
    t += STEPS.oven;
    record('oven', t === chosen.elapsed);
  }
  if (sear) {
    for (let i = 0; i < sear; i++) body.step(100, 400, STEPS.sear, 0);
    t += sear;
    record('sear', true);
  }
  const stop = t + chosen.after * 60 + 300;
  while (t < stop) {
    body.step(22, 10, STEPS.rest);
    t += STEPS.rest;
    record('rest');
  }
  return points;
}

export function roastPlan(query: string) {
  const params = new URLSearchParams(query);
  const input = planInput.parse(Object.fromEntries([...params].map(([key, value]) => [key,
    key === 'shape' || key === 'method' ? value : key === 'fan' ? (value === 'true' ? true : value === 'false' ? false : value) : Number(value),
  ])));
  const optionalRound = (n: number | null | undefined, step: number) => n == null ? n : round(n, step);
  const steak = meat({ ...input, thickness_mm: round(input.thickness_mm), start_c: round(input.start_c, 0.5),
    width_mm: optionalRound(input.width_mm, 5), length_mm: optionalRound(input.length_mm, 5),
    weight_g: optionalRound(input.weight_g, 10),
  }, optionalRound(input.alpha, 0.01));
  const h = decimal(input.h ?? (input.fan ? 50 : 35), 1);
  const ovenC = round(input.oven_c);
  const target = round(input.target_c, 0.5);
  const sear = input.method === 'reverse_sear' ? SEAR : 0;
  const chosen = cook(steak, ovenC, h, target, sear);
  const summarize = (out: Cook) => ({ method: input.method, oven_c: out.ovenC, minutes: round(out.elapsed / 60 * 10) / 10,
    pull_c: decimal(out.pull, 1), peak_c: decimal(out.top, 1), carryover_c: decimal(out.top - out.pull, 1),
    peak_after_min: decimal(out.after, 1), overcooked_mm: decimal(out.body.depthOver(target + 2), 1),
    gray_mm: decimal(out.body.depthOver(65), 1), reached: out.reached,
  });
  const ovens = (sear ? [200, 225, 250, 275, 300] : [325, 350, 375, 400, 425, 450])
    .map((f) => decimal((f - 32) * 5 / 9, 1)).filter((c) => Math.abs(c - ovenC) >= 1);
  return { ...summarize(chosen),
    sweep: [...ovens, ovenC].sort((a, b) => a - b).map((c) => summarize(c === ovenC ? chosen : cook(steak, c, h, target, sear))),
    trace: trace(steak, chosen, h, sear),
    profile: Array.from(steak.axes[0].r, (r, i) => ({ depth_mm: decimal((steak.half - r) * 1000, 2), peak_c: decimal(chosen.body.peak[i], 2) })).reverse(),
    steak: { width_mm: steak.width == null ? null : round(steak.width), length_mm: steak.length == null ? null : round(steak.length), h },
  };
}

function curve(steak: Meat, ovenC: number, h: number, readings: [number, number][]) {
  const body = new Body(steak);
  let t = 0, before = steak.start;
  return readings.map(([minute, measured]) => {
    while (t < minute * 60) {
      before = body.core;
      ovenStep(body, ovenC, h);
      t += STEPS.oven;
    }
    return body.core - (t - minute * 60) / STEPS.oven * (body.core - before) - measured;
  });
}

const squares = (r: number[]) => r.reduce((sum, value) => sum + value * value, 0);
const logMin = Math.log(4), logMax = Math.log(60);

export function roastTune(payload: unknown) {
  const { cooks, fan, alpha } = tuneInput.parse(payload);
  const defaultH = fan ? 50 : 35;
  const logs = cooks.map((log) => {
    const cores = log.readings.map(([, c]) => c);
    if (Math.max(...cores) - Math.min(...cores) < 5) throw new Error('The core has to rise at least 5 C in each cook to fit anything.');
    return { ...log, readings: log.readings.toSorted(([a, c], [b, d]) => a - b || c - d) };
  });
  const residuals = (x: number) => logs.flatMap((log) => curve(meat(log, alpha), log.oven_c, Math.exp(x), log.readings));
  let x = Math.log(defaultH), r = residuals(x), sse = squares(r), damping = 1e-3, normal = 0;
  const defaultRms = Math.sqrt(sse / r.length);
  for (let i = 0; i < 25; i++) {
    const column = residuals(x + 0.01).map((value, j) => (value - r[j]) / 0.01);
    normal = squares(column);
    if (normal === 0) break;
    const gradient = column.reduce((sum, value, j) => sum + value * r[j], 0);
    let trial: number, next: number[], trialSse: number;
    for (;;) {
      trial = Math.min(logMax, Math.max(logMin, x - gradient / (normal * (1 + damping))));
      next = residuals(trial);
      trialSse = squares(next);
      if (trialSse <= sse || damping > 1e6) break;
      damping *= 4;
    }
    const moved = Math.abs(trial - x);
    if (trialSse <= sse) { x = trial; r = next; sse = trialSse; damping /= 3; }
    if (moved < 1e-4 || damping > 1e6) break;
  }
  return { h: decimal(Math.exp(x), 2), default_h: defaultH,
    h_se_pct: normal > 0 ? decimal(100 * Math.sqrt(sse / (r.length - 1) / normal), 1) : null,
    h_on_bound: [logMin, logMax].some((edge) => Math.abs(x - edge) < 1e-6),
    rms_c: decimal(Math.sqrt(sse / r.length), 2), default_rms_c: decimal(defaultRms, 2), cooks: logs.length, readings: r.length,
  };
}
