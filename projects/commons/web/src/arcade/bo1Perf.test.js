// @vitest-environment node
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPerf } from '../../../backend/arcade/bo1_web/perf.mjs';

const arcade = resolve(process.cwd(), '../backend/arcade');
const web = resolve(arcade, 'bo1_web');
const ZOMBIES = { map: 'zombie_theater', round: 7, watching: false, over: false };

function open(Module, { zombies = () => ZOMBIES, firstFrameMs = 900, types = ['longtask', 'long-animation-frame'], ...rest } = {}) {
  let now = 0;
  let refresh = null;
  let report = null;
  let shown = null;
  let pending = [];
  const watched = [];
  class PerformanceObserver {
    static supportedEntryTypes = types;
    constructor(listener) { report = (entries) => listener({ getEntries: () => entries }); }
    observe({ type }) { watched.push(type); }
    takeRecords() { return pending.splice(0); }
  }
  const page = {
    Module, PerformanceObserver,
    performance: { now: () => now },
    document: { addEventListener: (_, listener) => { shown = listener; } },
    requestAnimationFrame: (next) => { refresh = next; },
  };
  const boot = { startedAt: 0, firstFrameMs, wasmFetchMs: 10, wasmCompileMs: 20, thaws: 0, errors: [] };
  const perf = createPerf({ boot, zombies, page, ...rest });
  return {
    perf, boot, page, watched,
    running: () => refresh !== null,
    tick(ms) { now += ms; const run = refresh; refresh = null; run?.(now); },
    wait(ms) { now += ms; },
    longTask: (startTime, duration, more) => report([{ startTime, duration, blockingDuration: duration - 50, ...more }]),
    queueTask: (startTime, duration, more) => { pending = [{ startTime, duration, blockingDuration: duration - 50, ...more }]; },
    show: () => shown(),
    now: () => now,
  };
}

// The ring of a v9 engine: 128 newest entries by absolute index, counted from the last reset.
function ringEngine(bootedAt = 0) {
  let ring = [];
  return {
    hitch(at, ms, cause = 0, fields = {}) {
      const entry = [ring.length + 1, ms, 0, 0, 0, 0, 0, 0, 0, 500, 0, 0, 0, 0, cause, at - bootedAt];
      for (const [i, value] of Object.entries(fields)) entry[i] = value;
      ring.push(entry);
    },
    module: {
      _rex_webgpu_presented_frames: () => 100,
      _rex_bo1_mouse_stat: (i) => [0, 0, 90, -5][i],
      _rex_webgpu_hitch_count: () => ring.length,
      _rex_webgpu_hitch_read: (i, field) => (i >= Math.max(0, ring.length - 128) && i < ring.length ? ring[i][field] ?? NaN : NaN),
      _rex_webgpu_perf_reset: () => { ring = []; },
    },
  };
}

// The counters of a v8 engine. Its phase stats are averages since the last reset, or totals.
function countingEngine() {
  const state = { frames: 0, draws: 0, pipelineMs: 0, pipelines: 0, prewarmMs: 0, shaderMs: 0, shaders: 0, textureMs: 0 };
  const mean = (total) => (state.frames ? total / state.frames : 0);
  return {
    state,
    module: {
      _rex_webgpu_presented_frames: () => state.frames,
      _rex_webgpu_phase_stat: (i) => ({ 3: mean(state.textureMs), 16: mean(state.draws), 22: state.frames, 34: state.pipelineMs, 35: state.pipelines })[i] ?? 0,
      _rex_webgpu_pipeline_prewarm_stat: (i) => (i === 8 ? state.prewarmMs : 0),
      _rex_webgpu_shader_cache_stat: (i) => ({ 3: state.shaders, 5: state.shaderMs })[i] ?? 0,
      _rex_webgpu_perf_reset: () => { state.draws = 0; state.pipelineMs = 0; state.textureMs = 0; },
    },
  };
}
function playing(options) {
  const engine = countingEngine();
  const game = open(engine.module, options);
  const frame = (ms = 10, change = {}) => {
    engine.state.frames += 1;
    for (const [name, by] of Object.entries(change)) engine.state[name] += by;
    game.tick(ms);
  };
  for (let i = 0; i < 5; i += 1) frame();
  return { ...game, engine, frame };
}

describe('Black Ops page files', () => {
  const served = /BO1_WEB_ASSETS[^=]*=\s*\{([\s\S]*?)\n\}/.exec(readFileSync(resolve(arcade, 'bo1_fridge.py'), 'utf8'))[1].match(/"[^"]+"/g).map((name) => name.slice(1, -1));

  it('serves every file that the page and its modules load', () => {
    const wanted = new Set();
    for (const name of readdirSync(web).filter((file) => /\.(mjs|html)$/.test(file))) {
      const text = readFileSync(resolve(web, name), 'utf8');
      for (const [, file] of text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"]\.\/([^'"]+)['"]/g)) wanted.add(file);
      for (const [, file] of text.matchAll(/url\("([\w-]+\.woff2)"\)/g)) wanted.add(file);
    }
    expect([...wanted]).toEqual(expect.arrayContaining(['perf.mjs', 'match.mjs', 'guest.mjs', 'quantico.woff2']));
    expect([...wanted].filter((file) => !served.includes(file))).toEqual([]);
    expect(served.filter((file) => !existsSync(resolve(web, file)))).toEqual([]);
  });
});

describe('window.__cozyPerf of Black Ops', () => {
  it('reports what the engine build can measure, and null for the rest', () => {
    const none = { zombies: () => null };
    const old = open({ _rex_webgpu_presented_frames: () => 500, _rex_webgpu_perf_stat: (i) => [120.04, 80, 60, 21.5, 8.333, 400][i] }, none).perf;
    expect(old).toMatchObject({ game: 'bo1', ready: true, bootMs: 900, playableMs: 900, wasmCompileMs: 20, avgFps: 120, avgMs: 8.33, onePctLowFps: 80, pointOnePctLowFps: null, p50Ms: null });
    expect(old).toMatchObject({ viewangles: null, position: null, alive: null, health: { session: null, gpu: null, io: null }, shader_cache: null, pipelines: null });

    const { perf } = open({ _rex_bo1_mouse_stat: (i) => [0, 0, 90, -5][i], _rex_bo1_probe: (i) => (i === 1 ? -1 : i), _rex_webgpu_health: () => 0, _rex_web_io_stat: () => 1 });
    expect(perf.viewangles).toEqual([-5, 90]);
    expect(perf.alive).toBe(true);
    expect(perf.snapshot().health).toEqual({ session: [0, null, 2, 3, 4, 5], gpu: [0, 0, 0, 0], io: [1, 1, 1, 1, 1] });
    const early = open(undefined, { ...none, firstFrameMs: null }).perf;
    expect(early).toMatchObject({ ready: false, frames: 0, avgFps: 0, errors: [], playableMs: null, hitch_summary: { total: 0, by_cause: [], worst: [] } });
    expect(early.resetWindow()).toBe(false);
  });

  it('stops measuring quietly when the engine fails, because the page takes an uncaught error for a crash', () => {
    const { module, hitch } = ringEngine();
    const game = open({ ...module, _rex_webgpu_hitch_read: () => { throw new WebAssembly.RuntimeError('unreachable'); } });
    hitch(5, 30);
    expect(() => game.tick(10)).not.toThrow();
    expect(game.running()).toBe(false);
  });
});

describe('hitches from the ring of the engine', () => {
  it('reads each entry once, with its cause and what was going on', () => {
    const engine = ringEngine(400);
    const game = open(engine.module);
    game.wait(1000);
    engine.hitch(1000, 40, 1, { 2: 31, 3: 4 });
    engine.hitch(1000, 60, 2, { 4: 50 });
    engine.hitch(1000, 30, 5, { 11: 2, 12: 1 });
    game.tick(0);
    engine.hitch(1010, 26, 7);
    game.tick(10);
    const seen = game.perf.hitches();
    expect(seen.map((one) => [one.seq, one.cause])).toEqual([[1, 'pipeline_compile'], [2, 'shader_compile'], [3, 'fridge_io'], [4, 'cpu_or_gpu_bound']]);
    expect(seen[0]).toMatchObject({ frame_ms: 40, pipeline_compile_ms: 31, new_pipelines: 4, draws: 500, map: 'zombie_theater', round: 7, viewangles: [-5, 90], alive: true, loaf_ms: 0, t_ms: 600 });
    expect(seen[2]).toMatchObject({ web_io_retries_delta: 2, web_io_pending: 1 });
  });

  it('names all 41 fields of the newest engine, and reports null for what an older one does not have', () => {
    const newer = ['longest_wait_ms', 'wait_gpu_lag', 'wait_gpu_done', 'refreshes_skipped', 'repeats', 'overdrawn', 'compiles_open',
      'modules_sent', 'module_kb', 'textures_destroyed', 'prewarmed_first_uses', 'canvas_configures', 'module_ms'];
    const engine = ringEngine();
    const game = open(engine.module);
    engine.hitch(5, 40, 0, Object.fromEntries(Array.from({ length: 25 }, (_, i) => [16 + i, 116 + i])));
    engine.hitch(6, 40, 0, Object.fromEntries(Array.from({ length: 12 }, (_, i) => [16 + i, 116 + i])));
    game.tick(10);
    const [now, older] = game.perf.hitches();
    expect(newer.map((name) => now[name])).toEqual(newer.map((_, i) => 128 + i));
    expect([now.worker_busy_ms, now.modules_released, older.modules_released]).toEqual([116, 127, 127]);
    expect(newer.map((name) => older[name])).toEqual(newer.map(() => null));
  });

  it('blames the page only when the engine has no cause, whichever report comes first', () => {
    const engine = ringEngine(400);
    const game = open(engine.module);
    expect(game.watched).toEqual(['long-animation-frame']);
    game.wait(1000);
    game.longTask(900, 80);
    engine.hitch(1000, 100, 0);
    game.tick(0);
    engine.hitch(1200, 100, 0);
    engine.hitch(1200, 100, 1);
    engine.hitch(1200, 100, 0);
    game.tick(200);
    game.longTask(1100, 40, { blockingDuration: 1 });
    expect(game.perf.hitches().map((one) => [one.cause, one.loaf_ms])).toEqual([['js_main_thread', 80], ['unattributed', 40], ['pipeline_compile', 40], ['unattributed', 40]]);
    game.queueTask(1150, 30, { blockingDuration: 1 });
    expect(game.perf.hitches().map((one) => one.cause)).toEqual(['js_main_thread', 'js_main_thread', 'pipeline_compile', 'js_main_thread']);
  });

  it('does not blame the page for a long frame that only waited for the GPU', () => {
    const engine = ringEngine();
    const game = open(engine.module);
    game.wait(1000);
    engine.hitch(1000, 120, 7);
    game.tick(0);
    game.longTask(880, 120, { blockingDuration: 0, scripts: [{ duration: 4, sourceURL: 'https://a.test/x.js', sourceFunctionName: 'tick' }] });
    expect(game.perf.hitches()).toMatchObject([{ cause: 'cpu_or_gpu_bound', loaf_ms: 0, loaf_script: null }]);
  });

  it('counts no more than the blocking part of a long frame', () => {
    const engine = ringEngine();
    const game = open(engine.module);
    game.wait(1000);
    engine.hitch(1000, 200, 7);
    game.tick(0);
    game.longTask(800, 200, { blockingDuration: 10 });
    expect(game.perf.hitches()).toMatchObject([{ cause: 'cpu_or_gpu_bound', loaf_ms: 60 }]);
  });

  it.each([
    ['https://api.example.test/arcade/bo1/match.mjs?fridge_token=secret#fridge_token=secret', 'readState', 'match.mjs readState'],
    ['https://api.example.test/arcade/bo1/play#fridge_token=a/secret', '', 'play'],
    ['blob:https://api.example.test/6f1c-secret', '_fd_write', 'blob _fd_write'],
    ['', '', null],
  ])('names the longest script of a frame that blocked, without its address: %s', (sourceURL, sourceFunctionName, name) => {
    const engine = ringEngine();
    const game = open(engine.module);
    game.wait(1000);
    engine.hitch(1000, 120, 7);
    game.tick(0);
    const scripts = [{ duration: 5, sourceURL: 'https://a.test/small.js', sourceFunctionName: 'small' }, { duration: 100, sourceURL, sourceFunctionName }];
    game.longTask(880, 120, { blockingDuration: 80, scripts });
    expect(game.perf.hitches()).toMatchObject([{ cause: 'js_main_thread', loaf_ms: 120, loaf_script: name }]);
    expect(JSON.stringify(game.perf.snapshot())).not.toContain('secret');
  });

  it('takes the whole of a long task in a browser that has no long animation frames', () => {
    const engine = ringEngine();
    const game = open(engine.module, { types: ['longtask'] });
    expect(game.watched).toEqual(['longtask']);
    game.wait(1000);
    engine.hitch(1000, 100, 0);
    game.tick(0);
    game.longTask(920, 80, { blockingDuration: undefined });
    expect(game.perf.hitches()).toMatchObject([{ cause: 'js_main_thread', loaf_ms: 80, loaf_script: null }]);
  });

  it('reads the 28 fields and the newer causes, and null for the fields that a build lacks', () => {
    const names = ['worker_busy_ms', 'ring_wait_ms', 'wait_reg_mem_ms', 'tex_load_ms', 'tex_load_bytes', 'compute_compile_ms', 'submits', 'passes', 'pass_breaks', 'gpu_lag_frames', 'prewarm_left', 'modules_released'];
    const values = names.map((_, i) => i + 100);
    const engine = ringEngine();
    const game = open(engine.module);
    game.wait(1000);
    [8, 9, 10].forEach((cause) => engine.hitch(1000, 40, cause, Object.fromEntries(values.map((value, i) => [i + 16, value]))));
    engine.hitch(1000, 40, 7);
    const seen = game.perf.hitches();
    expect(seen.map((one) => one.cause)).toEqual(['prewarm_module_release', 'compute_compile', 'guest_cpu_wait', 'cpu_or_gpu_bound']);
    expect(names.map((name) => seen[0][name])).toEqual(values);
    expect(names.map((name) => seen[3][name])).toEqual(names.map(() => null));
    expect(seen[3]).toMatchObject({ seq: 4, frame_ms: 40, draws: 500, t_ms: 1000 });
  });

  it('sums up causes and the worst five, and starts clean after a reset', () => {
    const engine = ringEngine();
    const game = open(engine.module);
    game.wait(5000);
    [30, 40, 60].forEach((ms) => engine.hitch(5000, ms, 1));
    [26, 27, 200].forEach((ms) => engine.hitch(5000, ms, 6));
    const summary = game.perf.snapshot().hitch_summary;
    expect(summary).toMatchObject({ total: 6, dropped: 0, over33: 3, over50: 2 });
    expect(summary.by_cause).toEqual([
      { cause: 'swap_wait', count: 3, share_pct: 50, total_ms: 253, mean_ms: 84.3, max_ms: 200 },
      { cause: 'pipeline_compile', count: 3, share_pct: 50, total_ms: 130, mean_ms: 43.3, max_ms: 60 },
    ]);
    expect(summary.worst.map((one) => one.frame_ms)).toEqual([200, 60, 40, 30, 27]);

    expect(game.perf.resetWindow()).toBe(true);
    expect(game.perf.hitchSummary()).toMatchObject({ total: 0, by_cause: [], worst: [] });
    engine.hitch(5000, 33, 3);
    expect(game.perf.hitches()).toMatchObject([{ seq: 1, cause: 'texture_unpack' }]);
  });

  it('counts entries that the ring overwrote before they were read', () => {
    const engine = ringEngine();
    const game = open(engine.module);
    game.wait(9000);
    for (let i = 0; i < 130; i += 1) engine.hitch(9000, 30, 7);
    expect(game.perf.hitchSummary()).toMatchObject({ total: 128, dropped: 2 });
  });

  it('leaves out the time that the tab was hidden', () => {
    const engine = ringEngine();
    const game = open(engine.module);
    game.wait(9000);
    game.show();
    engine.hitch(9010, 8000);
    game.tick(10);
    expect(game.perf.hitches()).toEqual([]);
  });
});

describe('hitches of a build without the ring', () => {
  it.each([
    ['pipeline_compile', { pipelineMs: 20, pipelines: 3 }],
    ['pipeline_compile', { prewarmMs: 20 }],
    ['shader_compile', { shaderMs: 25, shaders: 2, pipelineMs: 9 }],
    ['texture_unpack', { textureMs: 30 }],
    ['cpu_or_gpu_bound', { draws: 900 }],
    ['unattributed', {}],
  ])('finds %s in the counters of the slow frame alone', (cause, change) => {
    const game = playing();
    game.frame(10, { pipelineMs: 50, shaderMs: 50 });
    game.frame(40, change);
    game.frame();
    expect(game.perf.hitches()).toMatchObject([{ seq: 1, frame_ms: 40, cause, map: 'zombie_theater', round: 7, alive: true, textures_uploaded: null, swap_wait_ms: null }]);
  });

  it('finds fridge_io from file counters, or from the page when the build has none', () => {
    const game = playing();
    game.boot.thaws += 1;
    game.frame(40);
    let retries = 0;
    const newer = playing();
    newer.engine.module._rex_web_io_stat = (i) => (i === 2 ? retries : 0);
    newer.frame();
    retries = 2;
    newer.frame(40);
    expect([game, newer].map(({ perf }) => perf.hitches().map((one) => [one.cause, one.web_io_retries_delta]))).toEqual([[['fridge_io', 1]], [['fridge_io', 2]]]);
  });

  it('blames the page over a guess, but not over a measured compile', () => {
    const game = playing();
    game.frame(60, { draws: 900 });
    game.longTask(game.now() - 60, 55);
    game.frame(60, { shaderMs: 40 });
    game.longTask(game.now() - 60, 55);
    expect(game.perf.hitches().map((one) => one.cause)).toEqual(['js_main_thread', 'shader_compile']);
  });

  it('sees the engine stop while the page keeps refreshing', () => {
    const game = playing();
    for (let i = 0; i < 4; i += 1) game.tick(10);
    game.frame(10, { pipelineMs: 45 });
    expect(game.perf.hitches()).toMatchObject([{ frame_ms: 50, cause: 'pipeline_compile' }]);
  });

  it('waits for the first picture, and starts clean after a reset or a hidden tab', () => {
    const loading = playing({ firstFrameMs: null });
    loading.frame(400);
    expect(loading.perf.hitches()).toEqual([]);

    const game = playing();
    game.frame(40, { pipelineMs: 30 });
    expect(game.perf.hitchSummary().total).toBe(1);
    game.perf.resetWindow();
    expect(game.perf.hitches()).toEqual([]);
    game.frame(40);
    game.show();
    game.frame(5000);
    expect(game.perf.hitches()).toEqual([]);
    game.frame(30, { shaderMs: 12 });
    expect(game.perf.hitches()).toMatchObject([{ seq: 1, frame_ms: 30, cause: 'shader_compile', shader_compile_ms: 12 }]);
  });
});
