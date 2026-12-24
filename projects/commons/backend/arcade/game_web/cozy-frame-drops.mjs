// The moments around a game's slow frames, and what each one looks to have been lost to.
// The game names its columns and judges the cause; every buffer is made here, so a frame allocates nothing.

const RING = 256;
const RECENT = 60;
const MEDIAN_EVERY = 16;
const BIN_MS = 0.25;
const BINS = 1000;
const TYPICAL_WEIGHT = 1 / 64;
const TYPICAL_FRAMES = 30;
const STANDS_OUT = 1.4;
const COUNTED_MS = [33.4, 50, 100];
const HELD_OVER_MS = 100;
const MOST_HELD = 4;
const STILL_COVERED_MS = 2000; // Chrome lets short bursts of frames through between two slow ones.

const round = (n, digits = 2) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : null);

// A slow frame took over twice the recent median, or over `slowMs` and well over the median: on a PC that is always
// slower than `slowMs`, only the frames that stand out are slow, and the rest is `steadySlowSeconds` in the summary.
// `judge(row, at, typical, medianMs, settled)` names its cause: `row[at + 1 + i]` is column i, NaN when not measured,
// and `typical[1 + i]` its running mean over the other frames. Until `settled` that mean is of too few frames to compare
// with, so say 'unknown' unless the frame's own numbers show the cause. Earlier frames are at `row.back(at, n)`.
// Chrome draws a game about once a second while something covers it, and still calls the page visible. Two such frames in
// a row, with the long ones around them, are only `throttledSeconds`. A long frame on its own is a freeze, and counts.
// What the first `startMs` lost is also given on its own: loading's leftovers, not drops while playing.
export function createFrameDrops({ columns, judge, slowMs = 25, worst = 20, before = 30, after = 10, startMs = 5000 }) {
  const width = columns.length + 1;
  const span = before + 1 + after;
  const ring = new Float64Array(RING * width);
  const typical = new Float64Array(width);
  const learned = new Uint32Array(width);
  const recent = new Float64Array(RECENT);
  const sorted = new Float64Array(RECENT);
  const kept = Array.from({ length: worst }, () => ({
    ms: 0, medianMs: 0, matchMs: 0, cause: '', from: 0, length: 0, rows: new Float64Array(span * width),
  }));
  const binMs = new Float64Array(BINS + 1);
  const binFrames = new Uint32Array(BINS + 1);
  const over = new Uint32Array(COUNTED_MS.length);
  const causes = new Map();
  const open = { at: -1, ms: 0, medianMs: 0, matchMs: 0, cause: '' };
  let count = 0;
  let recentCount = 0;
  let medianMs = 0;
  let totalMs = 0;
  let worstMs = 0;
  let slow = 0;
  let usualFrames = 0;
  let steadySlowMs = 0;
  let judging = 0;
  const held = []; // Lengths of the last long frames: a drop, or the start of a throttled stretch?
  let throttled = false;
  let throttledMs = 0;
  let throttledAt = -Infinity;

  ring.back = (at, n) => (n > judging || n >= RING ? -1 : (at - n * width + ring.length) % ring.length);

  function reset() {
    count = 0;
    recentCount = 0;
    medianMs = 0;
    totalMs = 0;
    worstMs = 0;
    slow = 0;
    usualFrames = 0;
    steadySlowMs = 0;
    held.length = 0;
    throttled = false;
    throttledMs = 0;
    throttledAt = -Infinity;
    open.at = -1;
    typical.fill(0);
    learned.fill(0);
    binMs.fill(0);
    binFrames.fill(0);
    over.fill(0);
    causes.clear();
    for (const moment of kept) moment.ms = 0;
  }

  function noteMedian(ms) {
    recent[recentCount % RECENT] = ms;
    recentCount += 1;
    if (recentCount % MEDIAN_EVERY !== 0) return;
    const n = Math.min(recentCount, RECENT);
    sorted.fill(Infinity);
    for (let i = 0; i < n; i += 1) sorted[i] = recent[i];
    sorted.sort();
    medianMs = sorted[n >> 1];
  }

  function close() {
    if (open.at < 0) return;
    let slot = kept[0];
    for (const moment of kept) if (moment.ms < slot.ms) slot = moment;
    if (open.ms > slot.ms) {
      const from = Math.max(0, open.at - before, count - RING);
      const to = Math.min(count, open.at + after + 1);
      for (let frame = from; frame < to; frame += 1) {
        const source = (frame % RING) * width;
        const target = (frame - from) * width;
        for (let i = 0; i < width; i += 1) slot.rows[target + i] = ring[source + i];
      }
      slot.ms = open.ms;
      slot.medianMs = open.medianMs;
      slot.matchMs = open.matchMs;
      slot.cause = open.cause;
      slot.from = from - open.at;
      slot.length = to - from;
    }
    open.at = -1;
  }

  // Where the next frame's columns go in `row`; `commit` then counts it.
  function next() {
    return ((count + held.length) % RING) * width;
  }

  function judgeFrame(frame, ms, matchMs) {
    const at = (frame % RING) * width;
    judging = frame;
    if (medianMs > slowMs) steadySlowMs += ms;
    if (ms > 2 * medianMs || (ms > slowMs && ms > STANDS_OUT * medianMs)) {
      const cause = judge(ring, at, typical, medianMs, usualFrames >= TYPICAL_FRAMES);
      const lost = ms - medianMs;
      let tally = causes.get(cause);
      if (!tally) causes.set(cause, tally = { frames: 0, lostMs: 0, startLostMs: 0 });
      tally.frames += 1;
      tally.lostMs += lost;
      if (matchMs <= startMs) tally.startLostMs += lost;
      slow += 1;
      if (open.at < 0 || ms > open.ms) {
        open.at = frame;
        open.ms = ms;
        open.medianMs = medianMs;
        open.matchMs = matchMs;
        open.cause = cause;
      }
    } else {
      usualFrames += 1;
      for (let i = 1; i < width; i += 1) {
        const value = ring[at + i];
        if (value !== value) continue;
        learned[i] += 1;
        typical[i] += (value - typical[i]) * Math.max(TYPICAL_WEIGHT, 1 / learned[i]);
      }
    }
    if (open.at >= 0 && frame - open.at >= after) close();
  }

  const onceASecond = (ms) => Math.abs(ms - 1000) <= 50;

  function commit(ms) {
    if (!(ms > 0)) return;
    if (onceASecond(ms) && totalMs - throttledAt < STILL_COVERED_MS) throttled = true;
    if (ms <= HELD_OVER_MS) {
      settle();
      throttled = false;
      add(ms);
    } else if (throttled) {
      throttledMs += ms;
      throttledAt = totalMs;
    } else {
      held.push(ms);
      if (onceASecond(ms) && onceASecond(held.at(-2))) {
        for (const one of held) throttledMs += one;
        held.length = 0;
        throttled = true;
        throttledAt = totalMs;
      } else if (held.length === MOST_HELD) settle();
    }
  }

  // Each held frame's columns already wait in the ring, right behind the counted ones.
  function settle() {
    while (held.length) add(held.shift());
  }

  function add(ms) {
    ring[(count % RING) * width] = ms;
    totalMs += ms;
    if (ms > worstMs) worstMs = ms;
    const bin = Math.min(BINS, Math.floor(ms / BIN_MS));
    binMs[bin] += ms;
    binFrames[bin] += 1;
    for (let i = 0; i < COUNTED_MS.length; i += 1) if (ms > COUNTED_MS[i]) over[i] += 1;
    count += 1;
    const judged = medianMs > 0;
    if (judged) judgeFrame(count - 1, ms, totalMs);
    noteMedian(ms);
    if (judged || !(medianMs > 0)) return;
    // The first frames waited for a median to be judged by.
    let matchMs = 0;
    for (let frame = 0; frame < count; frame += 1) {
      const frameMs = ring[frame * width];
      matchMs += frameMs;
      judgeFrame(frame, frameMs, matchMs);
    }
  }

  // The mean of the slowest hundredth: whole bins from the top, then the last one's own mean for what is left of it.
  function onePctLowMs() {
    if (count < 100) return null;
    const wanted = Math.floor(count / 100);
    let left = wanted;
    let ms = 0;
    for (let bin = BINS; bin >= 0 && left > 0; bin -= 1) {
      if (!binFrames[bin]) continue;
      const taken = Math.min(left, binFrames[bin]);
      ms += (binMs[bin] / binFrames[bin]) * taken;
      left -= taken;
    }
    return ms / wanted;
  }

  function summary() {
    settle();
    const low = onePctLowMs();
    return {
      frames: count,
      seconds: round(totalMs / 1000, 1),
      avgFps: count ? round((count * 1000) / totalMs, 1) : null,
      onePctLowFps: low ? round(1000 / low, 1) : null,
      worstMs: count ? round(worstMs, 1) : null,
      over33: over[0],
      over50: over[1],
      over100: over[2],
      slowFrames: slow,
      steadySlowSeconds: round(steadySlowMs / 1000, 1),
      throttledSeconds: round(throttledMs / 1000, 1),
    };
  }

  function causeTotals() {
    settle();
    return Array.from(causes, ([cause, { frames, lostMs, startLostMs }]) => (
      { cause, frames, lostMs: Math.round(lostMs), startLostMs: Math.round(startLostMs) }))
      .sort((a, b) => b.lostMs - a.lostMs);
  }

  const readable = (value) => (value === value ? Number(value.toFixed(3)) : null);

  // Slowest first. Each frame is `[ms, ...columns]`, null where nothing was measured; `slowFrame` is its place among them.
  function moments(limit = worst) {
    settle();
    close();
    return kept.filter((moment) => moment.ms > 0).sort((a, b) => b.ms - a.ms).slice(0, limit).map((moment) => ({
      atSeconds: round(moment.matchMs / 1000, 1),
      ms: round(moment.ms, 1),
      medianMs: round(moment.medianMs, 1),
      cause: moment.cause,
      slowFrame: 0 - moment.from,
      frames: Array.from({ length: moment.length }, (_, frame) => Array.from(
        moment.rows.subarray(frame * width, (frame + 1) * width), readable)),
    }));
  }

  return { columns: ['ms', ...columns], row: ring, next, commit, reset, summary, causes: causeTotals, moments };
}
