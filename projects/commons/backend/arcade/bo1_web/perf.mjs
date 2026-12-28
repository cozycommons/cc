const HITCH_MS = 25;
const RING = 128;
const KEPT = 2000;
const KEPT_TASKS = 64;
// The order of `rex_webgpu_hitch_read`. Older builds end at `t_ms` or at `modules_released`, and the page reports null for the rest.
const FIELDS = ['seq', 'frame_ms', 'pipeline_compile_ms', 'new_pipelines', 'shader_compile_ms', 'new_shaders', 'texture_unpack_ms',
  'textures_uploaded', 'vertex_upload_kb', 'draws', 'swap_wait_ms', 'web_io_retries_delta', 'web_io_pending', 'skipped_draws', 'cause_id', 't_ms',
  'worker_busy_ms', 'ring_wait_ms', 'wait_reg_mem_ms', 'tex_load_ms', 'tex_load_bytes', 'compute_compile_ms', 'submits', 'passes',
  'pass_breaks', 'gpu_lag_frames', 'prewarm_left', 'modules_released',
  'longest_wait_ms', 'wait_gpu_lag', 'wait_gpu_done', 'refreshes_skipped', 'repeats', 'overdrawn', 'compiles_open',
  // In the frame and the 500 ms before it.
  'modules_sent', 'module_kb', 'textures_destroyed', 'prewarmed_first_uses', 'canvas_configures', 'module_ms'];
const NEWER_FIELDS = Object.fromEntries(FIELDS.slice(16).map((field) => [field, null]));
const CAUSES = ['unattributed', 'pipeline_compile', 'shader_compile', 'texture_unpack', 'vertex_upload', 'fridge_io', 'swap_wait', 'cpu_or_gpu_bound',
  'prewarm_module_release', 'compute_compile', 'guest_cpu_wait'];
const TIMED = [[1, 'pipeline_compile_ms'], [2, 'shader_compile_ms'], [3, 'texture_unpack_ms']];

// A long task counts as blocking from this point on.
const LONG_TASK_MS = 50;

const fixed = (value, digits) => (value === null ? null : Number(value.toFixed(digits)));

// The engine's own rule: the largest measured time wins, and reads and draw counts only explain what is left.
function causeOf(hitch) {
  const [cause, ms] = TIMED.map(([id, field]) => [id, hitch[field]]).sort((a, b) => b[1] - a[1])[0];
  if (ms >= 8 || ms >= 0.3 * hitch.frame_ms) return cause;
  if (hitch.web_io_retries_delta > 0 || hitch.web_io_pending > 0) return 5;
  return hitch.draws >= 100 ? 7 : 0;
}

// The page address can carry a token, so only the file name is kept. The engine itself runs from a blob.
function scriptName({ sourceURL = '', sourceFunctionName = '' }) {
  const path = sourceURL.split(/[?#]/)[0];
  const file = /^(blob|data):/.exec(path)?.[1] ?? path.split('/').pop();
  return [file, sourceFunctionName].filter(Boolean).join(' ') || null;
}
function topScript(scripts = []) {
  const [top] = [...scripts].sort((a, b) => b.duration - a.duration);
  return top ? scriptName(top) : null;
}

// `boot` is filled in by the page: startedAt, firstFrameMs, wasmFetchMs, wasmCompileMs, thaws and errors.
export function createPerf({ boot, zombies = () => null, map = null, page = window }) {
  const { performance, document } = page;
  // Older builds lack some of these exports, and then the page reports null.
  const read = (name, ...at) => page.Module?.[`_rex_${name}`]?.(...at) ?? null;
  const readAll = (name, count) => (read(name, 0) === null ? null
    : Array.from({ length: count }, (_, i) => { const value = read(name, i); return value === -1 ? null : value; }));
  const alive = (now = zombies()) => (now ? !now.watching && !now.over : null);
  const viewangles = () => { const yaw = read('bo1_mouse_stat', 2); return yaw === null ? null : [read('bo1_mouse_stat', 3), yaw]; };

  let held = [];
  let tasks = [];
  let dropped = 0;
  let cursor = 0;
  let engineBoot = Infinity;
  let before = null;
  let lastTick = 0;
  let late = false;
  let idle = 0;
  let shownAt = -Infinity;

  function blame(hitch, task) {
    const ms = Math.min(task.busy, Math.min(hitch.to, task.to) - Math.max(hitch.from, task.from));
    if (ms <= 0) return;
    hitch.entry.loaf_ms += ms;
    if (ms > hitch.longest) { hitch.longest = ms; hitch.entry.loaf_script = task.script; }
    if (hitch.open && hitch.entry.loaf_ms >= hitch.entry.frame_ms * 0.5) hitch.entry.cause = 'js_main_thread';
  }
  // The browser reports a long task after its frame, so either one can arrive first.
  function keepTasks(entries) {
    for (const { startTime, duration, blockingDuration, scripts } of entries) {
      // A long animation frame also lasts while the page waits for the GPU. Only its blocking part is work of the page.
      if (type === 'long-animation-frame' && !(blockingDuration > 0)) continue;
      const busy = type === 'long-animation-frame' ? blockingDuration + LONG_TASK_MS : duration;
      const task = { from: startTime, to: startTime + duration, busy, script: topScript(scripts) };
      held.forEach((hitch) => blame(hitch, task));
      tasks.push(task);
    }
    tasks = tasks.slice(-KEPT_TASKS);
  }
  const Observer = page.PerformanceObserver;
  const type = ['long-animation-frame', 'longtask'].find((name) => Observer?.supportedEntryTypes?.includes(name));
  const observer = type ? new Observer((list) => keepTasks(list.getEntries())) : null;
  observer?.observe({ type });

  function keep(entry, to, open) {
    const from = to - entry.frame_ms;
    if (from < shownAt) return;
    const now = zombies();
    const hitch = {
      from, to, open, longest: 0,
      entry: { ...entry, cause: CAUSES[entry.cause_id] ?? 'unattributed', loaf_ms: observer ? 0 : null, loaf_script: null, map: now?.map ?? map, round: now?.round ?? null, viewangles: viewangles(), alive: alive(now) },
    };
    tasks.forEach((task) => blame(hitch, task));
    if (held.push(hitch) > KEPT) { held.shift(); dropped += 1; }
  }

  function readRing(count) {
    if (count < cursor) cursor = 0;
    if (count - cursor > RING) { dropped += count - RING - cursor; cursor = count - RING; }
    for (; cursor < count; cursor += 1) {
      const entry = Object.fromEntries(FIELDS.map((field, i) => {
        const value = read('webgpu_hitch_read', cursor, i);
        return [field, Number.isFinite(value) ? value : null];
      }));
      if (entry.seq === null) { dropped += 1; continue; }
      // The engine counts from its own start, which is no later than any hitch was seen.
      engineBoot = Math.min(engineBoot, performance.now() - entry.t_ms);
      keep(entry, engineBoot + entry.t_ms, entry.cause_id === 0 || entry.cause_id === 7);
    }
  }

  const presented = () => read('webgpu_presented_frames');
  function counters(at) {
    const phase = (i) => read('webgpu_phase_stat', i) ?? 0;
    const frames = phase(22);
    return {
      at,
      presented: presented(),
      pipelineMs: phase(34) + (read('webgpu_pipeline_prewarm_stat', 7) ?? 0) + (read('webgpu_pipeline_prewarm_stat', 8) ?? 0),
      pipelines: phase(35),
      shaderMs: read('webgpu_shader_cache_stat', 5) ?? 0,
      shaders: (read('webgpu_shader_cache_stat', 1) ?? 0) + (read('webgpu_shader_cache_stat', 3) ?? 0),
      textureMs: phase(3) * frames,
      uploadKb: phase(20) * frames * 1024,
      draws: phase(16) * frames,
      skipped: phase(21),
      retries: read('web_io_stat', 2) ?? boot.thaws ?? 0,
    };
  }
  // Builds without the ring: a late refresh, or two refreshes in a row with no new picture from the engine.
  function watchFrames(at) {
    const gap = at - lastTick;
    if (boot.firstFrameMs === null || !before) {
      before = boot.firstFrameMs === null ? null : counters(at);
      late = false;
      idle = 0;
      return;
    }
    late ||= gap >= HITCH_MS;
    if (before.presented !== null && presented() <= before.presented) { idle += 1; return; }
    const now = counters(at);
    if (at - before.at >= HITCH_MS && (late || idle >= 2)) {
      const since = (name) => Math.max(0, now[name] - before[name]);
      const entry = {
        seq: dropped + held.length + 1, frame_ms: at - before.at,
        pipeline_compile_ms: since('pipelineMs'), new_pipelines: since('pipelines'),
        shader_compile_ms: since('shaderMs'), new_shaders: since('shaders'),
        texture_unpack_ms: since('textureMs'), textures_uploaded: null,
        vertex_upload_kb: since('uploadKb'), draws: Math.round(since('draws')), swap_wait_ms: null,
        web_io_retries_delta: since('retries'), web_io_pending: read('web_io_stat', 0), skipped_draws: since('skipped'), t_ms: at, ...NEWER_FIELDS,
      };
      entry.cause_id = causeOf(entry);
      keep(entry, at, ![1, 2, 3].includes(entry.cause_id));
    }
    before = now;
    late = false;
    idle = 0;
  }

  function collect(at) {
    const count = page.Module?._rex_webgpu_hitch_read ? read('webgpu_hitch_count') : null;
    if (count !== null) readRing(count);
    else if (at !== undefined) watchFrames(at);
  }
  // The page takes an uncaught engine error for a crash, so measuring stops quietly when a read fails.
  function tick(at) {
    try { collect(at); } catch { return; }
    lastTick = at;
    page.requestAnimationFrame(tick);
  }
  document.addEventListener('visibilitychange', () => { before = null; shownAt = performance.now(); });
  page.requestAnimationFrame(tick);

  function hitches() {
    collect();
    if (observer) keepTasks(observer.takeRecords());
    return held.map(({ entry }) => ({ ...entry }));
  }
  function hitchSummary() {
    const all = hitches();
    const by = new Map();
    for (const { cause, frame_ms: ms } of all) {
      const row = by.get(cause) ?? { cause, count: 0, share_pct: 0, total_ms: 0, mean_ms: 0, max_ms: 0 };
      by.set(cause, row);
      row.count += 1;
      row.total_ms += ms;
      row.max_ms = Math.max(row.max_ms, ms);
    }
    const rows = Array.from(by.values(), (row) => ({
      ...row, share_pct: fixed(100 * row.count / all.length, 1), total_ms: fixed(row.total_ms, 1), mean_ms: fixed(row.total_ms / row.count, 1), max_ms: fixed(row.max_ms, 1),
    }));
    return {
      total: all.length,
      dropped,
      over33: all.filter((hitch) => hitch.frame_ms > 33.4).length,
      over50: all.filter((hitch) => hitch.frame_ms > 50).length,
      by_cause: rows.sort((a, b) => b.total_ms - a.total_ms),
      worst: all.sort((a, b) => b.frame_ms - a.frame_ms).slice(0, 5),
    };
  }
  function resetWindow() {
    const reset = page.Module?._rex_webgpu_perf_reset;
    reset?.();
    observer?.takeRecords();
    held = [];
    tasks = [];
    dropped = 0;
    before = null;
    cursor = read('webgpu_hitch_count') ?? 0;
    return Boolean(reset);
  }

  const samples = () => Math.round(read('webgpu_perf_stat', 5) ?? 0);
  const stat = (index, digits, needed = 1) => (samples() >= needed ? fixed(read('webgpu_perf_stat', index), digits) : null);
  const newer = (...at) => ((read('webgpu_perf_version') ?? 1) >= 2 ? stat(...at) : null);
  const frames = () => presented() ?? 0;
  const shader = (i) => read('webgpu_shader_cache_stat', i);
  const pipeline = (i) => read('webgpu_pipeline_prewarm_stat', i);
  const fields = {
    engine: () => 'bo1-webgpu',
    source: () => 'engine',
    ready: () => frames() > 0,
    bootMs: () => boot.firstFrameMs ?? Math.round(performance.now() - boot.startedAt),
    opfsMountMs: () => null,
    wasmFetchMs: () => boot.wasmFetchMs,
    wasmCompileMs: () => boot.wasmCompileMs,
    playableMs: () => boot.firstFrameMs,
    coldBytes: () => null,
    fetchedPaks: () => null,
    frames,
    samples,
    windowMs: () => newer(13, 0),
    avgFps: () => stat(0, 1) ?? 0,
    avgMs: () => stat(4, 2),
    p50Ms: () => newer(6, 2),
    p95Ms: () => newer(7, 2, 20),
    p99Ms: () => newer(8, 2, 100),
    onePctLowFps: () => stat(1, 1, 100),
    pointOnePctLowFps: () => stat(2, 1, 1000),
    maxMs: () => stat(3, 2),
    hitchesOver16: () => newer(9, 0),
    hitchesOver33: () => newer(10, 0),
    hitchesOver50: () => newer(11, 0),
    freezesOver100: () => newer(12, 0),
    errors: () => boot.errors.slice(-20),
    viewangles,
    position: () => null,
    alive: () => alive(),
    health: () => ({ session: readAll('bo1_probe', 6), gpu: readAll('webgpu_health', 4), io: readAll('web_io_stat', 5) }),
    shader_cache: () => (shader(0) === null ? null : { enabled: shader(0), hits: shader(1), misses: shader(2), tint_compiles: shader(3), stored: shader(4), compile_ms: fixed(shader(5), 1), file_bytes: shader(6), flushes: shader(10), seeded: shader(12), flush_ms: fixed(shader(13), 1) }),
    pipelines: () => (pipeline(0) === null ? null : { saved: pipeline(0), queued: pipeline(1), ready: pipeline(3), used: pipeline(4) }),
    hitch_summary: hitchSummary,
  };
  const snapshot = () => ({ game: 'bo1', ...Object.fromEntries(Object.entries(fields).map(([name, get]) => [name, get()])) });
  const perf = { game: 'bo1', snapshot, resetWindow, reset: resetWindow, hitches, hitchSummary };
  for (const [name, get] of Object.entries(fields)) Object.defineProperty(perf, name, { enumerable: true, get });
  return perf;
}
