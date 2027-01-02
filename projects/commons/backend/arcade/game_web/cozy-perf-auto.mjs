// Watches any game page's frames and sends one small performance report a visit (cozy-perf-report.mjs). The server adds
// this to every web game's page, so a game needs no code for it. Signed-out players are not measured at all.
// A game that knows more of its own frames than a page can (`__cozyPerf.frameDrops`) sends its own report instead.
import { createFrameDrops } from './cozy-frame-drops.mjs';
import { browserName, createPerfReports, graphicsCard, isAutomated } from './cozy-perf-report.mjs';

const RING = 128; // Frames held back for what the browser tells only later about long ones.
const HELD_MS = 1000;
const CHECK_MS = 1000;
const LEAST_SECONDS = 10;
const LEAST_FRAMES = 100;
const LEAST_NEW_SECONDS = 10; // Hiding and showing a tab over and over sends no report each time.
const CHANGE_MS = 500;
const MAX_NAMES = 40;
const SHOWN_NAMES = 5;
const REFRESHES = 240;
const MAP = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const COLUMNS = ['workMs', 'lateMs', 'scriptMs', 'layoutMs', 'loads', 'changed'];
const [WORK, LATE, SCRIPT, LAYOUT, LOADS, CHANGED] = COLUMNS.keys();

export function judgeFrame(row, at, typical, medianMs) {
  const value = (column) => row[at + 1 + column];
  const half = (row[at] - medianMs) / 2;
  if (value(CHANGED)) return 'window_change';
  if (value(SCRIPT) >= half) return 'script';
  if (value(LAYOUT) >= half) return 'layout';
  if (value(WORK) - typical[1 + WORK] + value(LATE) >= half) return 'page_work';
  if (value(LOADS)) return 'loading';
  return value(WORK) >= 0 ? 'outside_page' : 'unknown';
}

// `file.js:function`, without the address: a page's own address holds its launch ticket.
export function scriptName({ sourceURL = '', sourceFunctionName = '', invoker = '' }) {
  const plain = (text) => text.split(/[?#]/)[0].split('/').pop().replace(/[^A-Za-z0-9_.$ ():-]/g, '').trim().slice(0, 48);
  return [plain(sourceURL), plain(sourceFunctionName) || plain(invoker)].filter(Boolean).join(':') || 'inline';
}

export function createPageMonitor({ now = () => performance.now() } = {}) {
  const drops = createFrameDrops({ columns: COLUMNS, judge: judgeFrame, worst: 5, before: 3, after: 2 });
  const held = new Float64Array(RING * (COLUMNS.length + 2)); // [ms, end, ...columns]
  const width = COLUMNS.length + 2;
  const names = new Map();
  let first = 0;
  let next = 0;
  let changedAt = -Infinity;

  function settle(until) {
    for (; first < next; first += 1) {
      const from = (first % RING) * width;
      if (held[from + 1] > until) return;
      const into = drops.next();
      for (let i = 0; i < COLUMNS.length; i += 1) drops.row[into + 1 + i] = held[from + 2 + i];
      drops.commit(held[from]);
    }
  }

  // The held frame that the span from `start` to `end` took the most of, or -1.
  function frameOf(start, end) {
    let best = -1;
    let most = 0;
    for (let frame = first; frame < next; frame += 1) {
      const from = (frame % RING) * width;
      const shared = Math.min(end, held[from + 1]) - Math.max(start, held[from + 1] - held[from]);
      if (shared > most) { most = shared; best = from; }
    }
    return best;
  }

  return {
    drops,
    // A frame of `ms` that ended at `end`, with the page's work in it and how late the page came to it.
    frame(ms, end, work = NaN, late = NaN) {
      if (!(ms > 0)) return;
      if (next - first === RING) settle(held[(first % RING) * width + 1]);
      const into = (next % RING) * width;
      held[into] = ms;
      held[into + 1] = end;
      held[into + 2 + WORK] = work;
      held[into + 2 + LATE] = late;
      held[into + 2 + SCRIPT] = 0;
      held[into + 2 + LAYOUT] = 0;
      held[into + 2 + LOADS] = 0;
      held[into + 2 + CHANGED] = end - ms <= changedAt + CHANGE_MS && end >= changedAt ? 1 : 0;
      next += 1;
      settle(end - HELD_MS);
    },
    // The browser's own account of a frame of 50 ms or more.
    long({ startTime, duration, styleAndLayoutStart = 0, scripts = [] }) {
      const at = frameOf(startTime, startTime + duration);
      if (at < 0) return;
      for (const script of scripts) {
        held[at + 2 + SCRIPT] += script.duration;
        const name = scriptName(script);
        const known = names.get(name);
        if (known) { known.ms += script.duration; known.count += 1; } else if (names.size < MAX_NAMES) names.set(name, { ms: script.duration, count: 1 });
      }
      if (styleAndLayoutStart > 0) held[at + 2 + LAYOUT] += Math.max(0, startTime + duration - styleAndLayoutStart);
    },
    loaded(end) {
      const at = frameOf(end - 1, end + 100);
      if (at >= 0) held[at + 2 + LOADS] += 1;
    },
    changed() { changedAt = now(); },
    finish() { settle(Infinity); },
    reset() {
      first = next;
      names.clear();
      drops.reset();
    },
    scripts: () => Array.from(names, ([name, { ms, count }]) => ({ name, ms: Math.round(ms), count }))
      .sort((a, b) => b.ms - a.ms).slice(0, SHOWN_NAMES),
  };
}

const own = () => globalThis.__cozyPerf;
const mapOf = (perf) => perf?.map ?? perf?.meta?.map ?? undefined;
const quietly = (read) => { try { return read(); } catch { return undefined; } };

export function startMonitor({ game, token, url, page = window, readCard = graphicsCard, reports = createPerfReports({ game, token, ...(url && { url }) }) }) {
  if (!token || !game || isAutomated()) return null;
  const { document } = page;
  const monitor = createPageMonitor();
  const refreshes = new Float64Array(REFRESHES);
  const errors = [];
  const channel = new MessageChannel();
  let counting = false;
  let map;
  let ticks = 0;
  let lastTick = 0;
  let tickAt = 0;
  let work = NaN;
  let late = NaN;
  let sentSeconds = 0;
  let raf = 0;
  let early = 0;
  let stopped = false;

  // Handled once the browser is done with the frame that the message was sent in.
  channel.port1.onmessage = () => { work = performance.now() - tickAt; };

  function tick(at) {
    if (stopped) return;
    raf = page.requestAnimationFrame(tick);
    tickAt = performance.now();
    late = tickAt - at;
    const ms = at - lastTick;
    if (lastTick > 0 && ms > 0) {
      refreshes[ticks % REFRESHES] = ms;
      ticks += 1;
      if (counting) monitor.frame(ms, at, work, late);
    }
    lastTick = at;
    work = NaN;
    channel.port2.postMessage(0);
  }

  function begin(nextMap) {
    monitor.reset();
    sentSeconds = 0;
    map = nextMap;
  }

  const loadDone = () => !page.cozyLoad || Boolean(page.cozyLoad.done);

  // Once a second, not each frame: reading a game's counters can cost more than counting a frame.
  function check() {
    const perf = own();
    if (typeof perf?.frameDrops === 'function') return stop();
    if (!counting && !document.hidden && loadDone() && (!perf || perf.ready !== false)) {
      counting = true;
      lastTick = 0;
      begin(quietly(() => mapOf(perf)));
    }
    const playing = quietly(() => mapOf(perf));
    if (counting && playing !== map) {
      send('match');
      reports.next();
      begin(playing);
    }
    return undefined;
  }

  function refreshHz() {
    const n = Math.min(ticks, REFRESHES);
    return n < 30 ? null : Math.round(1000 / refreshes.slice(0, n).sort()[n >> 3]);
  }

  function send(ended) {
    if (stopped || typeof own()?.frameDrops === 'function') return;
    monitor.finish();
    const { drops } = monitor;
    const summary = drops.summary();
    if (summary.seconds < LEAST_SECONDS || summary.frames < LEAST_FRAMES || summary.seconds - sentSeconds < LEAST_NEW_SECONDS) return;
    sentSeconds = summary.seconds;
    const perf = own();
    const { bootMs, opfsMountMs, wasmFetchMs, wasmCompileMs, playableMs, coldBytes, engine, errors: known = [], ...counted } = quietly(() => perf?.snapshot?.()) ?? {};
    // An engine on its own thread may draw at another pace than the page.
    const engineCounts = counted.source === 'engine'
      ? { engineAvgFps: counted.avgFps, engineOnePctLowFps: counted.onePctLowFps, engineP99Ms: counted.p99Ms, engineMaxMs: counted.maxMs } : {};
    const numbers = (values) => Object.fromEntries(Object.entries(values).filter(([, value]) => value === null || Number.isFinite(value)));
    reports.send({
      map: MAP.test(map ?? '') ? map : undefined,
      versions: typeof engine === 'string' && /^[A-Za-z0-9][\w.+-]{0,63}$/.test(engine) ? { engine } : {},
      summary: numbers({ ...summary, ...engineCounts }),
      causes: drops.causes(),
      columns: drops.columns,
      moments: drops.moments(),
      scripts: monitor.scripts(),
      load: numbers({ bootMs, opfsMountMs, wasmFetchMs, wasmCompileMs, playableMs, coldBytes }),
      screen: { width: Math.round(page.innerWidth * page.devicePixelRatio), height: Math.round(page.innerHeight * page.devicePixelRatio), refreshHz: refreshHz() },
      browser: browserName(),
      gpu: readCard(),
      errors: [...known, ...errors],
    }, ended);
  }

  const observers = [];
  function observe(type, note) {
    if (typeof PerformanceObserver !== 'function' || !PerformanceObserver.supportedEntryTypes?.includes(type)) return;
    const observer = new PerformanceObserver((list) => { if (counting) list.getEntries().forEach(note); });
    observer.observe({ type });
    observers.push(observer);
  }

  const isBenignError = (text) => typeof text === 'string' && /ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)/i.test(text);
  const noteError = (text) => { if (errors.length < 5 && text && !isBenignError(text)) errors.push(String(text).slice(0, 300)); };
  const onError = ({ message }) => noteError(message);
  const onRejection = ({ reason }) => noteError(reason?.message ?? reason);
  const onVisible = () => {
    if (document.hidden) send('closed');
    counting = false; // The gap itself is no frame. The next check counts on.
    lastTick = 0;
    if (!document.hidden) resume();
  };
  const onLeave = () => send('closed');
  function resume() {
    if (!stopped && loadDone() && own()?.ready !== false) counting = true;
  }
  const listeners = [
    [page, 'error', onError], [page, 'unhandledrejection', onRejection], [page, 'pagehide', onLeave],
    [page, 'blur', monitor.changed], [page, 'focus', monitor.changed], [page, 'resize', monitor.changed],
    [document, 'visibilitychange', onVisible],
  ];

  function stop() {
    stopped = true;
    page.clearInterval(timer);
    page.cancelAnimationFrame(raf);
    page.cancelIdleCallback?.(early);
    channel.port1.close();
    for (const observer of observers) observer.disconnect();
    for (const [target, type, listener] of listeners) target.removeEventListener(type, listener);
  }

  for (const [target, type, listener] of listeners) target.addEventListener(type, listener);
  observe('long-animation-frame', monitor.long);
  observe('resource', ({ responseEnd }) => monitor.loaded(responseEnd));
  const timer = page.setInterval(check, CHECK_MS);
  raf = page.requestAnimationFrame(tick);
  // Read while the page loads and kept: this opens a drawing context, which a report sent at a map change would do in
  // the middle of play. A page that is already being played is left alone.
  if (typeof page.requestIdleCallback === 'function') {
    early = page.requestIdleCallback(() => { if (!counting && typeof own()?.frameDrops !== 'function') quietly(readCard); });
  }
  return { monitor, check, send, stop };
}

// Added to a page by the server as `cozy-perf-auto.mjs?game=<id>`. A game may clear its token from the address early.
const asked = new URL(import.meta.url).searchParams.get('game');
if (asked && typeof window === 'object') {
  // A page with the shared loading screen is ready when that screen says so, and it tells the shell itself.
  if (window.parent !== window) {
    const covered = window.cozyLoad && !window.cozyLoad.done;
    if (!window.cozyLoad) window.parent.postMessage({ type: 'cozy-game-ready', game: asked }, '*');
    const reportPainted = () => {
      let transferBytes = 0;
      let requestCount = 0;
      let cachedCount = 0;
      try {
        for (const entry of performance.getEntriesByType('resource')) {
          if (typeof entry.transferSize === 'number') {
            transferBytes += entry.transferSize;
            if (entry.transferSize === 0 && entry.encodedBodySize > 0) cachedCount += 1;
            else if (entry.transferSize > 0) requestCount += 1;
          }
        }
      } catch {}
      const boost = window.__cozyBoostStats;
      if (boost) cachedCount += boost.cacheHits || 0;
      window.parent.postMessage({
        type: 'cozy-game-painted',
        game: asked,
        transferBytes,
        requestCount,
        cachedCount,
      }, '*');
    };
    const afterPaint = () => {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => requestAnimationFrame(reportPainted));
      else setTimeout(reportPainted, 0);
    };
    if (covered) window.addEventListener('cozy-load-ready', afterPaint, { once: true });
    else afterPaint();
  }
  const hash = new URLSearchParams((location.hash || new URL(performance.getEntriesByType('navigation')[0]?.name || location.href).hash).slice(1));
  startMonitor({ game: asked, token: hash.get('profile') || hash.get('profile_token') || '' });
}
