// Results are borrowed until the next query. Keep input order for capped
// effects, including when the exporter interleaves multiple players' events.
function cursor(rows, start, end, expired, lookback = 0) {
  const index = (rows ?? []).map((row, order) => ({ row, order, start: start(row), end: end(row) }));
  index.sort((a, b) => a.start - b.start);
  let latest = -Infinity;
  for (const item of index) item.latest = latest = Math.max(latest, item.end);

  const active = [];
  let next = 0, previous = -Infinity;
  return t => {
    if (t === previous) return active;
    if (t < previous || t - previous > 0.5) {
      // Prefix maxima retain long-lived effects that started before shorter ones.
      let lo = 0, hi = index.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (index[mid].latest < t - lookback) lo = mid + 1;
        else hi = mid;
      }
      next = lo;
      active.length = 0;
    }
    previous = t;
    let count = 0;
    for (const item of active) {
      if (!expired(item, t)) active[count++] = item;
    }
    while (next < index.length && index[next].start <= t) {
      const item = index[next++];
      if (expired(item, t)) continue;
      let i = count++;
      while (i && active[i - 1].order > item.order) {
        active[i] = active[i - 1];
        i--;
      }
      active[i] = item;
    }
    active.length = count;
    return active;
  };
}

function rowsOf(query) {
  const result = [];
  return t => {
    const active = query(t);
    result.length = active.length;
    for (let i = 0; i < active.length; i++) result[i] = active[i].row;
    return result;
  };
}

export function shotWindow(rows, overlay = false) {
  const start = overlay ? s => s.t : s => s[0];
  const duration = overlay ? 1.6 : 0.18;
  return rowsOf(cursor(rows, start, start,
    overlay ? (item, t) => item.start <= t - duration : (item, t) => item.start < t - duration, duration));
}

export function utilityWindow(rows, radar = false) {
  return cursor(rows, u => u.t, u => {
    const end = u.end === undefined ? Infinity : u.end;
    return !radar && u.kind === "wall" && u.broken_at != null ? Math.min(end, u.broken_at + 0.5) : end;
  }, (item, t) => t > item.end || !Array.isArray(item.row.at));
}

export function grenadeWindow(rows) {
  return rowsOf(cursor(rows, g => g.t, g => {
    if (g.kind === "he") return g.t + 0.7;
    if (g.kind === "flash") return g.t + 0.4;
    return g.end ?? -Infinity;
  }, ({ row: g }, t) => {
    if (!g.at) return true;
    if (g.kind === "he" || g.kind === "flash") return t - g.t >= (g.kind === "he" ? 0.7 : 0.4);
    return !(t < g.end);
  }));
}

export const CAST_RING_LIFE = 0.55;

export function castWindow(rows) {
  return cursor(rows, u => u.t, u => u.t + CAST_RING_LIFE,
    ({ row }, t) => t - row.t > CAST_RING_LIFE || !Array.isArray(row.at));
}
