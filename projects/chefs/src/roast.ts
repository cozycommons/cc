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
  model_version: z.enum(['v1', 'v2']).default('v1'),
  method: z.enum(['reverse_sear', 'roast']).default('reverse_sear'),
  target_c: z.number().min(45).max(63).default(54.5), oven_c: oven.default(121),
  fan: z.boolean().default(false), h: z.number().min(4).max(60).nullish(), alpha,
});
const tuneInput = z.object({ fan: z.boolean().default(false), alpha, cooks: z.array(z.object({
  ...size, oven_c: oven, readings: z.array(z.tuple([z.number().min(0).max(720), z.number().min(-5).max(100)])).min(3).max(720),
})).min(1).max(10) });

type ModelVersion = z.output<typeof planInput>['model_version'];
type Size = z.output<typeof tuneInput>['cooks'][number];
type Geometry = Pick<Size, 'shape' | 'thickness_mm' | 'start_c' | 'width_mm' | 'length_mm' | 'weight_g'>;
type Field = Float64Array;
type Part = { coefficient: number; fields: Field[] };

const STEPS = { oven: 15, sear: 1, rest: 10 };
const LIMIT = 12 * 3600;
const SEAR = 60;
const REST_MAX_S = 4 * 3600;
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

  constructor(readonly radius: number, radial: number, n: number, readonly diffusivity: number) {
    this.dr = radius / (n - 1);
    this.r = sequence(n, (i) => i * this.dr);
    this.volume = this.r.map((r) => (Math.min(radius, r + this.dr / 2) ** (radial + 1)
      - Math.max(0, r - this.dr / 2) ** (radial + 1)) / (radial + 1));
    this.face = this.r.slice(0, -1).map((r) => Math.min(radius, r + this.dr / 2) ** radial);
    this.surface = radius ** radial;
    this.ones = fill(n, 1);
  }

  relax(field: Field, h: number, dt: number, source = 0, leftH = 0, leftSource = 0): Field {
    const key = `${h}:${dt}:${leftH}`;
    const n = field.length;
    let matrix = this.factors.get(key);
    if (!matrix) {
      const g = this.face.map((a) => this.diffusivity * dt * a / this.dr);
      const b = this.volume.map((v, i) => v + (g[i - 1] ?? 0) + (g[i] ?? 0));
      b[n - 1] += h * dt * this.surface * this.diffusivity / 0.46;
      b[0] += leftH * dt * this.diffusivity / 0.46;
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
    const scale = dt * this.diffusivity / 0.46;
    out[0] = this.volume[0] * field[0] + scale * leftSource;
    for (let i = 1; i < n; i++) out[i] = this.volume[i] * field[i] - w[i] * out[i - 1];
    out[n - 1] += scale * this.surface * source;
    out[n - 1] *= inv[n - 1];
    for (let i = n - 2; i >= 0; i--) out[i] = (out[i] + g[i] * out[i + 1]) * inv[i];
    return out;
  }
}

function meat(input: Geometry, a: number | null | undefined, version: ModelVersion = 'v1') {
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
  const full = version === 'v2' && !cylinder ? new Axis(2 * half, 0, 79, diffusivity) : undefined;
  return { half, width, length, start: input.start_c, axes, version, full };
}

type Meat = ReturnType<typeof meat>;

type Stage = { phase: 'oven' | 'sear' | 'rest'; outside: number; h: number };
type Water = { film: number; reserve: number };
const air: Stage = { phase: 'rest', outside: 22, h: 5 };
const pan: Stage = { phase: 'sear', outside: 215, h: 400 * 0.35 };
const filmMax = 0.32;
const latentHeat = 2.26e6;
const vapor = (c: number) => 0.61078 * Math.exp(17.27 * c / (237.3 + c));

function exchange(stage: Stage, c: number) {
  const a = stage.outside + 273.15, b = c + 273.15;
  return stage.h + 0.95 * 5.670374419e-8 * (a + b) * (a * a + b * b);
}

function crust(stage: Stage, c: number, radius: number, water: Water) {
  if (stage.phase !== 'oven') return 0;
  const loss = filmMax + 140 * radius - (water.film + water.reserve);
  const resistance = Math.min(0.12, 0.00026 * Math.max(10, stage.outside - 90) * loss);
  const ratio = resistance * exchange(stage, c);
  return (stage.outside - c) * ratio / (1 + ratio);
}

function flux(stage: Stage, c: number, radius: number, water: Water, dt: number) {
  const contact = stage.phase === 'sear';
  const source = contact ? stage.h * stage.outside
    : stage.h * c + exchange(stage, c) * (stage.outside - c - crust(stage, c, radius, water));
  const supply = Math.min(water.reserve, (filmMax - water.film) * (1 - Math.exp(-dt / 360)));
  const film = water.film + supply;
  const gradient = Math.max(0, vapor(Math.min(c, 100)) - 0.5 * vapor(22));
  const transfer = contact ? 150 : (stage.phase === 'rest' ? 6 : 1.65) * stage.h;
  const latent = Math.min(film * latentHeat / dt, transfer * gradient * film / (film + 0.04));
  return { source: source - latent, water: { film: Math.max(0, film - latent * dt / latentHeat), reserve: water.reserve - supply } };
}

class Body {
  parts: Part[] = [];
  lines: Field[] = [];
  water: Water[] = [];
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
    out.lines = this.lines;
    out.water = this.water;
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

  advance(stage: Stage, dt: number, face?: 'a' | 'b') {
    const { axes, full } = this.meat;
    if (!this.lines.length) {
      this.lines = axes.map((axis) => fill(axis.r.length, this.meat.start));
      this.water = axes.map((axis) => ({ film: filmMax, reserve: 140 * axis.radius }));
    }
    const centre = axes[0].r.length - 1;
    if (face && full && this.lines[0].length === centre + 1) {
      const line = this.lines[0];
      this.lines = [sequence(full.r.length, (i) => line[Math.abs(i - centre)]), ...this.lines.slice(1)];
      this.water = [...this.water, this.water[0]];
    }
    const unfolded = this.lines[0].length > centre + 1;
    const water = this.water.slice();
    const side = face ? air : stage;
    const lines = this.lines.map((field, i) => {
      const right = i || (unfolded && face === 'a') ? side : stage;
      const result = flux(right, field[field.length - 1], axes[i].radius, water[i], dt);
      water[i] = result.water;
      if (i === 0 && unfolded && full) {
        const left = face === 'b' ? side : stage;
        const other = flux(left, field[0], axes[i].radius, water[water.length - 1], dt);
        water[water.length - 1] = other.water;
        return full.relax(field, right.h, dt, result.source, left.h, other.source);
      }
      if (i === 0 && !full && stage.phase === 'sear') {
        const free = flux(air, field[field.length - 1], axes[i].radius, this.water[i], dt);
        const arc = 0.25;
        water[i] = { film: arc * result.water.film + (1 - arc) * free.water.film, reserve: result.water.reserve };
        return axes[i].relax(field, arc * right.h + (1 - arc) * air.h, dt, arc * result.source + (1 - arc) * free.source);
      }
      return axes[i].relax(field, right.h, dt, result.source);
    });
    if (lines.length > 1) {
      if (stage.phase === 'oven') {
        let lo = this.core, hi = stage.outside;
        for (let i = 0; i < 12; i++) {
          const mid = (lo + hi) / 2;
          if (flux(stage, mid, axes[0].radius, this.water[0], dt).source > stage.h * mid) lo = mid;
          else hi = mid;
        }
        this.outside = hi;
      } else if (stage.phase === 'sear' && this.outside === this.meat.start) this.outside = stage.outside;
      const centres = lines.map((f, i) => f[i === 0 && unfolded ? centre : 0]);
      let hot = Math.max(this.outside, this.core, ...centres);
      if (hot <= Math.max(...centres)) hot = Math.max(hot, ...lines.map(f => Math.max(...f)));
      const cold = Math.min(0, this.core, ...centres);
      let core = this.core;
      for (const value of centres) {
        const limit = value > this.core ? hot : cold;
        if (limit !== this.core) core += (limit - core) * ((value - this.core) / (limit - this.core));
      }
      for (let i = 0; i < lines.length; i++) {
        const field = lines[i], current = centres[i];
        const limit = core > current ? hot : cold;
        if (core === current || limit === current) continue;
        const fraction = (core - current) / (limit - current);
        for (let j = 0; j < field.length; j++) {
          const gap = limit - field[j];
          if (core > current ? gap > 0 : gap < 0) field[j] += gap * fraction;
        }
      }
    }
    this.lines = lines;
    this.water = water;
    this.temperature = unfolded
      ? sequence(centre + 1, (i) => Math.max(lines[0][centre + i], lines[0][centre - i]))
      : lines[0].slice();
    if (stage.phase === 'oven') this.temperature[centre] += crust(stage, this.surface, axes[0].radius, water[0]);
    this.peak = this.peak.map((value, i) => Math.max(value, this.temperature[i]));
  }

  searStep(second: number) {
    if (this.meat.version === 'v2') this.advance(pan, STEPS.sear, second < SEAR ? 'a' : 'b');
    else this.step(100, 400, STEPS.sear, 0);
  }

  restStep() {
    if (this.meat.version === 'v2') this.advance(air, STEPS.rest);
    else this.step(22, 10, STEPS.rest);
  }

  depthOver(limit: number) {
    const node = this.peak.findLastIndex((value) => value <= limit);
    const { half, axes: [axis] } = this.meat;
    return node < 0 ? half * 1000 : Math.max(0, (half - axis.r[node] - axis.dr / 2) * 1000);
  }
}

function ovenStep(body: Body, ovenC: number, h: number) {
  const start = body.meat.start;
  if (body.meat.version === 'v2') body.advance({ phase: 'oven', outside: ovenC, h: h * 0.55 }, STEPS.oven);
  else if (ovenC <= 70 || start >= 70) body.step(ovenC, h, STEPS.oven);
  else body.step(70, h * (ovenC - start) / (70 - start), STEPS.oven);
}

function finish(body: Body, sear: number) {
  let top = body.core, topAt = 0;
  for (let i = 0; i < sear; i++) {
    body.searStep(i);
    if (body.core > top) { top = body.core; topAt = (i + 1) * STEPS.sear; }
  }
  const cores: [number, number][] = [[sear, body.core]];
  for (let t = sear + STEPS.rest; t <= sear + REST_MAX_S; t += STEPS.rest) {
    body.restStep();
    cores.push([t, body.core]);
    if (body.core > top) { top = body.core; topAt = t; }
    else if (t - topAt > 120) break;
  }
  const settled = cores.find(([, core]) => core >= top - 0.3)?.[0] ?? topAt;
  const last = cores.length - 1;
  const truncated = cores[last][0] >= sear + REST_MAX_S && cores[last][1] > cores[last - 1][1];
  return { top, after: settled / 60, trueAfter: topAt / 60, truncated, body };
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
    for (let i = 0; i < sear; i++) {
      body.searStep(i);
      t += STEPS.sear;
      record('sear', i + 1 === sear);
    }
  }
  const stop = chosen.elapsed + Math.round(chosen.after * 60) + 300;
  while (t < stop) {
    body.restStep();
    t += STEPS.rest;
    record('rest', t >= stop);
  }
  return points;
}

export function roastPlan(query: string) {
  const params = new URLSearchParams(query);
  const input = planInput.parse(Object.fromEntries([...params].map(([key, value]) => [key,
    key === 'shape' || key === 'method' || key === 'model_version' ? value : key === 'fan' ? (value === 'true' ? true : value === 'false' ? false : value) : Number(value),
  ])));
  const optionalRound = (n: number | null | undefined, step: number) => n == null ? n : round(n, step);
  const steak = meat({ ...input, thickness_mm: round(input.thickness_mm), start_c: round(input.start_c, 0.5),
    width_mm: optionalRound(input.width_mm, 5), length_mm: optionalRound(input.length_mm, 5),
    weight_g: optionalRound(input.weight_g, 10),
  }, optionalRound(input.alpha, 0.01), input.model_version);
  const h = decimal(input.h ?? (input.fan ? 50 : 35), 1);
  const ovenC = round(input.oven_c);
  const target = round(input.target_c, 0.5);
  const sear = input.method === 'reverse_sear' ? SEAR * (input.model_version === 'v2' ? 2 : 1) : 0;
  const chosen = cook(steak, ovenC, h, target, sear);
  const summarize = (out: Cook) => ({ method: input.method, oven_c: out.ovenC, minutes: round(out.elapsed / 60 * 10) / 10,
    pull_c: decimal(out.pull, 1), peak_c: decimal(out.top, 1), carryover_c: decimal(out.top - out.pull, 1),
    true_peak_after_min: decimal(out.trueAfter, 1), rest_truncated: out.truncated,
    peak_after_min: decimal(out.after, 1), overcooked_mm: decimal(out.body.depthOver(target + 2), 1),
    gray_mm: decimal(out.body.depthOver(65), 1), reached: out.reached,
  });
  const ovens = (sear ? [200, 225, 250, 275, 300] : [325, 350, 375, 400, 425, 450])
    .map((f) => decimal((f - 32) * 5 / 9, 1)).filter((c) => Math.abs(c - ovenC) >= 1);
  return { model_version: input.model_version, ...summarize(chosen),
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
    const readings = log.readings.toSorted(([a, c], [b, d]) => a - b || c - d);
    if (readings[readings.length - 1][0] - readings[0][0] < 1 / 60) {
      throw new Error('Use readings at least one second apart across the cook.');
    }
    return { ...log, readings };
  });
  const residuals = (x: number) => logs.flatMap((log) => curve(meat(log, alpha), log.oven_c, Math.exp(x), log.readings));
  let x = Math.log(defaultH), r = residuals(x), sse = squares(r), damping = 1e-3, normal = 0;
  const defaultRms = Math.sqrt(sse / r.length);
  for (let i = 0; i < 25; i++) {
    const column = residuals(x + 0.01).map((value, j) => (value - r[j]) / 0.01);
    normal = squares(column);
    if (normal <= 1e-12) break;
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
  const variance = sse / (r.length - 1);
  if (!Number.isFinite(normal) || normal <= 4 * Math.max(variance, 0.1 ** 2)) {
    throw new Error('The fit is too uncertain. Log more readings while the core is warming.');
  }
  return { fit_quality: { status: 'calibrated', residual_rms_c: decimal(Math.sqrt(sse / r.length), 2) },
    h: decimal(Math.exp(x), 2), default_h: defaultH,
    h_se_pct: decimal(100 * Math.sqrt(variance / normal), 1),
    h_on_bound: [logMin, logMax].some((edge) => Math.abs(x - edge) < 1e-6),
    rms_c: decimal(Math.sqrt(sse / r.length), 2), default_rms_c: decimal(defaultRms, 2), cooks: logs.length, readings: r.length,
  };
}

const sample = z.tuple([z.number().min(0).max(720), z.number().min(-5).max(100)]);
const forecastInput = z.object({
  shape: size.shape, thickness_mm: size.thickness_mm, model_version: planInput.shape.model_version,
  alpha: z.number().min(0.6).max(2.5).default(1.2), reached: z.boolean().default(true),
  minutes: z.number().positive().max(720), carryover_c: z.number().min(0).max(100),
  peak_c: z.number().min(-5).max(100), curve: z.array(sample).min(2).max(722), readings: z.array(sample).max(720),
});

export function roastForecast(payload: unknown) {
  const input = forecastInput.parse(payload);
  const { curve, minutes, carryover_c: carryover, peak_c: peakC } = input;
  const end = curve[curve.length - 1][0];
  if (curve[0][0] !== 0 || curve.some(([t], i) => i > 0 && t <= curve[i - 1][0]) || Math.abs(end - minutes) > 0.06) {
    throw new Error('Use the heating trace from zero through the planned pull.');
  }
  const ordered = [...new Map(input.readings)].sort(([a], [b]) => a - b);
  const samples = ordered.length <= 60 ? ordered : [
    ordered[0], ...Array.from({ length: 58 }, (_, j) => ordered[1 + Math.floor((2 * j + 1) * (ordered.length - 2) / 116)]),
    ordered[ordered.length - 1],
  ];
  const n = samples.length, elapsed = samples.at(-1)?.[0] ?? 0;
  const radius = input.thickness_mm / 2, prior = 0.16 + Math.min(0.12, 1.2 / radius), noise = 0.8;

  function at(t: number) {
    let lo = 1, hi = curve.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (curve[mid][0] < t) lo = mid + 1;
      else hi = mid;
    }
    const [a, x] = curve[lo - 1], [b, y] = curve[lo];
    return x + (y - x) * (Math.min(t, b) - a) / (b - a);
  }

  function member(offset: number) {
    const lead = offset ** 2 / (12 * input.alpha * (input.shape === 'cylinder' ? 2 : 1));
    let rate = 1, normal = 0, loss = 0, scatter = 0;
    for (let iteration = 0; iteration < 7; iteration++) {
      normal = loss = scatter = 0;
      let gradient = 0;
      for (const [minute, measured] of samples) {
        const t = minute * rate + Math.min(lead, minute * 0.35);
        const err = measured - at(t);
        const slope = (at(t + 0.02 * minute) - at(t - 0.02 * minute)) / 0.04;
        const weight = Math.min(1, 1.5 * noise / Math.max(1e-9, Math.abs(err)));
        normal += weight * slope ** 2;
        gradient += weight * slope * err;
        scatter += weight * err ** 2;
        loss += weight * err ** 2 * (2 - weight);
      }
      const penalty = (noise / prior) ** 2 * Math.max(1, n / 8);
      const step = (gradient - penalty * (rate - 1)) / (normal + penalty);
      if (Math.abs(step) < 0.00001 || iteration === 6) break;
      rate = Math.max(0.55, Math.min(1.8, rate + Math.max(-0.25, Math.min(0.25, step))));
    }
    const rms = Math.sqrt(scatter / Math.max(1, n));
    const precision = normal / Math.max(noise, rms) ** 2 / Math.max(1, n / 32);
    return { rate, variance: 1 / (1 / prior ** 2 + precision), rms, loss: loss / Math.max(1, n) };
  }

  const width = Math.min(4.5, radius * 0.32);
  const fits = [0, width / 2, width].map(member);
  const best = Math.min(...fits.map(f => f.loss));
  const weights = fits.map(f => Math.exp(-2 * (f.loss - best) / Math.max(noise ** 2, best)));
  const average = (value: (f: ReturnType<typeof member>) => number) =>
    fits.reduce((sum, f, i) => sum + weights[i] * value(f), 0) / weights.reduce((x, y) => x + y);
  let rate = average(f => f.rate);
  let variance = average(f => f.variance + (f.rate - rate) ** 2);
  const rms = average(f => f.rms);
  let gain = Math.max(0, 1 - variance / prior ** 2);
  const errors = ordered.map(([m, c]) => at(m * rate) - c);
  const residual = Math.sqrt(squares(errors) / Math.max(1, errors.length));
  let offTrack = false;
  if (n >= 3 && elapsed >= 3 && elapsed - ordered[0][0] >= 2) {
    const first = Math.min(ordered.length - 3, ordered.findIndex(([m]) => m >= elapsed - 10));
    const [since, initial] = ordered[first];
    const rise = ordered[ordered.length - 1][1] - initial;
    const expected = at(elapsed * rate) - at(since * rate);
    const stalled = elapsed - since >= 2 && (rise <= -2 || (expected >= 2 && rise <= 0.5));
    offTrack = residual > 5 || Math.sqrt(squares(errors.slice(first)) / (errors.length - first)) > 5 || stalled;
  }
  const informative = !offTrack && n >= 3 && elapsed >= 3 && elapsed - samples[0][0] >= 2 &&
    samples.filter(([, c]) => c >= curve[0][1] + 2).length >= 2 && samples[n - 1][1] - samples[0][1] >= 2 &&
    gain >= 0.5 && input.reached;
  if (!informative) { rate = 1; variance = prior ** 2; gain = 0; }
  const pull = minutes / rate;
  const discrepancy = informative ? Math.max(0, rms - noise) / 18 + Math.max(0, rms - 1.5 * noise) / 4 +
    Math.max(0, Math.abs(rate - 1) - 2 * prior) : 0;
  const spread = 1.645 * Math.sqrt(variance + 0.035 ** 2 + discrepancy ** 2);
  const carry = carryover * (1 + 0.5 * (rate - 1));
  const peak = peakC + carry - carryover;
  const carryBand = Math.hypot(carryover * spread / 2, 1.645 * Math.max(noise, informative ? rms : 0));
  const slope = (at(end) - at(end * 0.95)) / 0.05;
  const scale = informative ? 0.45 : 1;
  const peakBand = Math.hypot(carryBand, slope * spread / rate) * scale;
  const rounded = (x: number, scale = 10) => Math.floor(x * scale + 0.5) / scale;
  const remaining = (t: number) => rounded(Math.max(0, t - elapsed));
  return {
    model_version: input.model_version, fallback: !informative,
    pull_minutes: rounded(pull), remaining_minutes: remaining(pull), peak_c: rounded(peak), carryover_c: rounded(carry),
    prediction_interval: {
      level: 0.9,
      remaining_minutes: [remaining(minutes / (rate + spread)), remaining(minutes / Math.max(0.25, rate - spread))],
      peak_c: [rounded(peak - peakBand), rounded(peak + peakBand)],
      carryover_c: [rounded(Math.max(0, carry - carryBand * scale)), rounded(carry + carryBand * scale)],
    },
    fit_quality: {
      status: offTrack ? 'off_track' : informative ? 'updated' : 'static', fallback: !informative,
      information_gain: rounded(gain, 1000), rate_multiplier: rounded(rate, 10000),
      residual_rms_c: n ? rounded(residual, 100) : null,
    },
  };
}
