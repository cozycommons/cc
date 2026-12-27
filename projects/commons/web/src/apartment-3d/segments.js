const precision = 1e-6;
const seam = 0.0508;

export function axisOf(item) {
  let angle = -item.rotation % Math.PI;
  if (angle < 0) angle += Math.PI;
  const key = Math.round(angle / Math.PI * 1e7) % 1e7;
  const dx = Math.cos(key * Math.PI / 1e7);
  const dz = Math.sin(key * Math.PI / 1e7);
  const along = item.x * dx + item.z * dz;
  return { key, dx, dz, offset: item.z * dx - item.x * dz, start: along - item.width / 2, end: along + item.width / 2 };
}

export function groupWalls(walls) {
  const axes = new Map();
  const hosts = new Map();
  const lines = [];
  const spans = walls.map((wall) => ({ ...axisOf(wall), wall })).sort((a, b) => a.offset - b.offset);
  for (const span of spans) {
    if (!axes.has(span.key)) axes.set(span.key, []);
    const parallel = axes.get(span.key);
    let line = parallel.at(-1);
    if (!line || span.offset - line.offset > seam) {
      const { dx, dz, offset } = span;
      line = { dx, dz, offset, spans: [], cuts: [] };
      parallel.push(line);
      lines.push(line);
    }
    line.spans.push(span);
    hosts.set(span.wall.id, { span, line });
  }
  return { axes, hosts, lines };
}

export function alignOpenings(walls, openings, tolerance) {
  const { axes, hosts, lines } = groupWalls(walls);
  for (const line of lines) {
    let longest;
    line.spans.sort((a, b) => a.start - b.start);
    for (const span of line.spans) {
      if (!longest || span.end > longest.end) longest = span;
      span.farthest = longest.wall;
    }
  }
  function upperBound(list, field, value) {
    let low = 0, high = list.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (list[mid][field] <= value) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  return openings.flatMap((opening) => {
    const { key, offset, start, end } = axisOf(opening);
    const valid = (span) => span.key === key && Math.abs(span.offset - offset) <= tolerance + 1e-7 &&
      span.start <= start + tolerance && span.end >= end - tolerance;
    const existing = hosts.get(opening.hostWallId);
    if (existing && valid(existing.span)) return [opening];
    const parallel = axes.get(key) ?? [];
    let candidate;
    let best = Infinity;
    for (let i = upperBound(parallel, 'offset', offset - tolerance - seam); i < parallel.length; i++) {
      const line = parallel[i];
      if (line.offset > offset + tolerance + 1e-7) break;
      const index = upperBound(line.spans, 'start', start + tolerance) - 1;
      if (index < 0) continue;
      const span = hosts.get(line.spans[index].farthest.id).span;
      if (!valid(span)) continue;
      const distance = Math.abs(offset - span.offset);
      if (distance < best - 1e-7) {
        best = distance;
        candidate = span.wall;
      } else if (Math.abs(best - distance) < 1e-7) candidate = null;
    }
    return candidate ? [{ ...opening, hostWallId: candidate.id }] : [];
  });
}

export function splitWalls({ walls, openings }) {
  const { lines, hosts } = groupWalls(walls);
  for (const opening of openings) {
    const host = hosts.get(opening.hostWallId);
    if (host) host.line.cuts.push({ ...axisOf(opening), opening });
  }
  const result = [];
  for (const { dx, dz, offset, spans, cuts } of lines) {
    const events = [...spans, ...cuts].flatMap((span) => [
      { at: span.start, span, add: true }, { at: span.end, span, add: false },
    ]).sort((a, b) => a.at - b.at);
    const active = [];
    const gaps = [];
    const sides = [[], []];
    let start = events[0].at;
    for (const { at, span, add } of events) {
      for (const stack of [active, gaps, ...sides]) {
        while (stack.length && stack.at(-1).end <= start) stack.pop();
      }
      if (active.length && at - start > precision) {
        const wall = active.at(-1).wall;
        const opening = gaps.at(-1)?.opening;
        const mid = (start + at) / 2;
        result.push({
          wall, opening, width: at - start, x: mid * dx - offset * dz, z: mid * dz + offset * dx,
          rotation: -Math.atan2(dz, dx), normal: { x: -dz, z: dx },
          roomSides: sides.map((side) => side.at(-1)?.wall.roomId ?? null),
        });
      }
      if (add && span.wall) {
        active.push(span);
        sides[span.wall.side > 0 ? 1 : 0].push(span);
      } else if (add) gaps.push(span);
      start = at;
    }
  }
  return result;
}
