import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Minus, Navigation, Plus, MapPin } from 'lucide-react';
import { useBasemap } from './basemap.js';
import LocateButton from './LocateButton.jsx';
import { mins, rememberSpot } from './live.js';

// Default drawing size; the map takes its container's size once measured.
const W = 360;
const H = 420;
const M_PER_DEG = 111320;
// The view is a center and `r`, the meters from the center to the left and right edges.
const MIN_R = 150;
const MAX_R = 3000;
const clampR = (r) => Math.min(MAX_R, Math.max(MIN_R, r));
// Street names show at walking zoom; station names at street zoom.
const NAMES_BELOW_R = 1300;
const STATION_NAMES_BELOW_R = 600;

// Status colors with a text label in the legend, never color alone. Each holds the count drawn
// on it (white, or its `ink`) at 4.5:1 or better. Amber is light and red is dark, so the two
// stay apart without red-green vision.
export const LEVELS = [
  { key: 'ok', label: '3+', color: '#047857' },
  { key: 'low', label: '1–2', color: '#fbbf24', ink: '#451a03', edge: '#92400e' },
  { key: 'out', label: 'No', color: '#b91c1c' },
  { key: 'closed', label: 'Closed', color: '#64748b' },
  // Drawn hollow: its counts are at least 15 minutes old.
  { key: 'unknown', label: 'Not reporting', color: '#64748b' },
];
const STYLE = Object.fromEntries(LEVELS.map((l) => [l.key, l]));
const COUNT = { dock: 'docks', ebike: 'ebikes', bike: 'bikes' };
export const COUNTED = { dock: 'open docks', ebike: 'e-bikes', bike: 'bikes' };
const TONE = { go: '#047857', likely: '#0f766e', risky: '#b45309', skip: '#b91c1c', unknown: '#64748b' };

export function level(stations, i, need) {
  if (stations.flags[i] & 4) return 'unknown';
  const serving = need === 'dock' ? stations.flags[i] & 2 : stations.flags[i] & 1;
  if (!serving) return 'closed';
  const count = stations[COUNT[need]][i];
  return count >= 3 ? 'ok' : count > 0 ? 'low' : 'out';
}

export function project(view, lng, lat) {
  const w = view.w ?? W, h = view.h ?? H;
  const k = Math.cos((view.lat * Math.PI) / 180);
  const s = w / 2 / view.r;
  return [w / 2 + (lng - view.lng) * M_PER_DEG * k * s, h / 2 - (lat - view.lat) * M_PER_DEG * s];
}

export function unproject(view, x, y) {
  const w = view.w ?? W, h = view.h ?? H;
  const k = Math.cos((view.lat * Math.PI) / 180);
  const s = w / 2 / view.r;
  return { lng: view.lng + (x - w / 2) / (M_PER_DEG * k * s), lat: view.lat - (y - h / 2) / (M_PER_DEG * s) };
}

// The view that shows every point inside the part of the map left uncovered by
// floating controls and the sheet: `inset` is { top, left } in pixels and
// `bottom`, the fraction of the height the sheet covers. With some margin.
export function fitView(points, w, h, inset = {}) {
  const { top = 0, left = 0, bottom = 0 } = inset;
  const lats = points.map((p) => p.lat), lngs = points.map((p) => p.lng);
  const lat = (Math.min(...lats) + Math.max(...lats)) / 2, lng = (Math.min(...lngs) + Math.max(...lngs)) / 2;
  const k = Math.cos((lat * Math.PI) / 180);
  const spanX = (Math.max(...lngs) - Math.min(...lngs)) * M_PER_DEG * k;
  const spanY = (Math.max(...lats) - Math.min(...lats)) * M_PER_DEG;
  const free = Math.max(80, h * (1 - bottom) - top);
  const freeW = Math.max(80, w - left);
  // r is half the width in meters: fit the span in 72% of the free width and height.
  const r = clampR(Math.max((spanX / (0.72 * freeW)) * w, (spanY / (0.72 * free)) * w) / 2);
  const mPerPx = (2 * r) / w;
  // Move the center so the points sit in the middle of the uncovered area.
  const shiftY = (h / 2 - (top + free / 2)) * mPerPx;
  const shiftX = (w / 2 - (left + freeW / 2)) * mPerPx;
  return { lat: lat - shiftY / M_PER_DEG, lng: lng + shiftX / (M_PER_DEG * k), r };
}

// Drawn bottom to top. Minor streets and bike lanes drop out when zoomed far out.
const STREETS = [['sea', 'bk-street--sea', 0], ['water', 'bk-street--water', 0], ['park', 'bk-street--park', 0],
  ['minor', 'bk-street--minor', 1500], ['major', 'bk-street--major', 0], ['bike', 'bk-street--bike', 1500]];

// Street names that fit: none overlapping, and one per name within about 170 px.
function placeNames(names, view, w, h) {
  if (!names || view.r > NAMES_BELOW_R) return [];
  const placed = [];
  for (const n of names) {
    const [x, y] = project({ ...view, w, h }, n.lng, n.lat);
    if (x < 20 || x > w - 20 || y < 20 || y > h - 20) continue;
    const half = n.text.length * 3.1 + 4;
    const clash = placed.some((p) => {
      const d = Math.hypot(p.x - x, p.y - y);
      return d < half + p.half || (p.text === n.text && d < 170);
    });
    if (!clash) placed.push({ ...n, x, y, half });
    if (placed.length >= 70) break;
  }
  return placed;
}

function overlaps(a, b, pad = 3) {
  return !(a.x2 + pad < b.x1 || a.x1 - pad > b.x2 || a.y2 + pad < b.y1 || a.y1 - pad > b.y2);
}

// Screen-space collision-free placement for route time pills and station name labels, inside the
// part of the map between `top` and `bottom` that nothing covers.
function placeAnnotations(pills, labels, reserved, w, top, bottom) {
  const occupied = [...reserved];
  const placedPills = [];
  for (const p of pills) {
    const half = p.label.length * 3.6 + 8;
    const candidates = [
      { x: p.x, y: p.y - 24 },
      { x: p.x, y: p.y + 26 },
      { x: p.x + half + 14, y: p.y },
      { x: p.x - half - 14, y: p.y },
    ];
    for (const c of candidates) {
      const box = { x1: c.x - half, y1: c.y - 10, x2: c.x + half, y2: c.y + 10 };
      if (box.x1 < 6 || box.x2 > w - 6 || box.y1 < top || box.y2 > bottom) continue;
      if (p.force || !occupied.some((o) => overlaps(box, o, 2))) {
        occupied.push(box);
        placedPills.push({ ...p, px: c.x, py: c.y, half });
        break;
      }
    }
  }

  const placedLabels = [];
  for (const l of labels) {
    const half = l.text.length * 3.3 + 4;
    const candidates = [
      { x: l.x, y: l.y + 23 },
      { x: l.x, y: l.y - 22 },
    ];
    const fits = candidates
      .map((c) => ({ ...c, box: { x1: c.x - half, y1: c.y - 7, x2: c.x + half, y2: c.y + 7 } }))
      .filter(({ box }) => box.x1 >= 6 && box.x2 <= w - 6 && box.y1 >= top && box.y2 <= bottom);
    const spot = fits.find(({ box }) => !occupied.some((o) => overlaps(box, o, 2))) ?? (l.force ? fits[0] : null);
    if (spot) {
      occupied.push(spot.box);
      placedLabels.push({ ...l, lx: spot.x, ly: spot.y });
    }
  }
  return { placedPills, placedLabels, occupied };
}

// A street name's box on screen, as turned to follow its street.
function nameBox({ x, y, half, deg }) {
  const turn = (deg * Math.PI) / 180;
  const dx = Math.abs(half * Math.cos(turn)) + Math.abs(6 * Math.sin(turn));
  const dy = Math.abs(half * Math.sin(turn)) + Math.abs(6 * Math.cos(turn));
  return { x1: x - dx, y1: y - dy, x2: x + dx, y2: y + dy };
}

const sameSpot = (a, b) => a && b && Math.abs(a.lat - b.lat) < 0.00025 && Math.abs(a.lng - b.lng) < 0.00025;

// Interactive street + live station map supporting browsing, station options, and full trip routes.
export default function BikeMap({
  stations, need, home, you = null, center, focus, highlight = [], selected = null,
  routes = null, trip = null, fit = null, inset = {},
  geo = null, watching = false, onLocate = null, onSelect, onClearSelect, onPin, onPlanPin, onPanStart, onCounts,
}) {
  const start = focus ?? home ?? trip?.origin ?? center;
  const [view, setView] = useState(() => ({ lat: start.lat, lng: start.lng, r: clampR(focus?.radius ?? 700) }));
  const [size, setSize] = useState({ w: W, h: H });
  const [transform, setTransformState] = useState({ tx: 0, ty: 0, s: 1 });
  const live = useRef(transform);
  const setTransform = useCallback((next) => {
    live.current = typeof next === 'function' ? next(live.current) : next;
    setTransformState(live.current);
  }, []);
  const [pin, setPin] = useState(null);
  const frame = useRef(null);
  const svg = useRef(null);
  const gesture = useRef(null);
  const pointers = useRef(new Map());
  const wheelTimer = useRef(null);
  const lastTap = useRef(null);
  const inertiaRaf = useRef(null);
  const { w, h } = size;
  const v = useMemo(() => ({ ...view, w, h }), [view, w, h]);

  const stopInertia = useCallback(() => {
    if (inertiaRaf.current != null) {
      cancelAnimationFrame(inertiaRaf.current);
      inertiaRaf.current = null;
    }
  }, []);
  useEffect(() => stopInertia, [stopInertia]);

  useLayoutEffect(() => {
    const node = frame.current;
    if (!node || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => {
      const box = node.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) setSize({ w: Math.round(box.width), h: Math.round(box.height) });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const pad = view.r * 1.3 / M_PER_DEG;
  const k = Math.cos((view.lat * Math.PI) / 180);
  const streets = useBasemap(view.lat - pad * (h / w), view.lng - pad / k, view.lat + pad * (h / w), view.lng + pad / k);
  const paths = useMemo(() => {
    if (!streets) return [];
    const toPath = (line) => line.map(([lng, lat], i) => {
      const [x, y] = project(v, lng, lat);
      return `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
    }).join('');
    return STREETS.filter(([layer, , hideAbove]) => streets[layer] && (!hideAbove || view.r <= hideAbove))
      .map(([layer, className]) => [layer, className, streets[layer].map(toPath).join('')]);
  }, [streets, v, view.r]);
  const names = useMemo(() => placeNames(streets?.names, view, w, h), [streets, view, w, h]);

  const near = useMemo(() => {
    const out = [];
    stations.lat.forEach((lat, i) => {
      const [x, y] = project(v, stations.lng[i], lat);
      if (x > -60 && x < w + 60 && y > -60 && y < h + 60) out.push([i, x, y]);
    });
    return out;
  }, [stations, v, w, h]);

  const commit = useCallback(() => {
    const t = live.current;
    if (t.s === 1 && t.tx === 0 && t.ty === 0) return;
    const next = unproject(v, (w / 2 - t.tx) / t.s, (h / 2 - t.ty) / t.s);
    rememberSpot(next);
    setView({ ...next, r: clampR(v.r / t.s) });
    setTransform({ tx: 0, ty: 0, s: 1 });
  }, [setTransform, v, w, h]);

  const svgPoint = (event) => {
    const box = svg.current.getBoundingClientRect();
    return [((event.clientX - box.left) / box.width) * w, ((event.clientY - box.top) / box.height) * h];
  };
  const boundScale = (s) => Math.min(view.r / MIN_R, Math.max(view.r / MAX_R, s));

  const zoomAt = (factor, cx = w / 2, cy = h / 2) => {
    setTransform((t) => {
      const s = Math.min(view.r / MIN_R, Math.max(view.r / MAX_R, t.s * factor));
      const f = s / t.s;
      return { s, tx: cx - (cx - t.tx) * f, ty: cy - (cy - t.ty) * f };
    });
  };

  const onPointerDown = (event) => {
    stopInertia();
    svg.current.setPointerCapture?.(event.pointerId);
    const pt = svgPoint(event);
    pointers.current.set(event.pointerId, pt);
    const pts = [...pointers.current.values()];
    const now = performance.now();
    gesture.current = {
      t0: live.current, moved: false, notifiedPan: false,
      p0: pts[0], lastPt: pts[0], lastT: now, vx: 0, vy: 0,
      m0: pts.length === 2 ? [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2] : null,
      d0: pts.length === 2 ? Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]) : null,
    };
  };
  const onPointerMove = (event) => {
    if (!pointers.current.has(event.pointerId) || !gesture.current) return;
    const pt = svgPoint(event);
    pointers.current.set(event.pointerId, pt);
    const pts = [...pointers.current.values()];
    const g = gesture.current;
    if (pts.length === 1 && !g.m0) {
      const now = performance.now();
      const dt = now - g.lastT;
      if (dt >= 8 && dt <= 120) {
        g.vx = (pts[0][0] - g.lastPt[0]) / dt;
        g.vy = (pts[0][1] - g.lastPt[1]) / dt;
      }
      g.lastPt = pts[0];
      g.lastT = now;
      const dx = pts[0][0] - g.p0[0], dy = pts[0][1] - g.p0[1];
      if (Math.hypot(dx, dy) > 4) {
        g.moved = true;
        if (!g.notifiedPan) {
          g.notifiedPan = true;
          setPin(null);
          onPanStart?.();
        }
      }
      setTransform({ ...g.t0, tx: g.t0.tx + dx, ty: g.t0.ty + dy });
    } else if (pts.length === 2 && g.m0) {
      g.moved = true;
      g.vx = 0;
      g.vy = 0;
      if (!g.notifiedPan) {
        g.notifiedPan = true;
        setPin(null);
        onPanStart?.();
      }
      const m = [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2];
      const s = boundScale(g.t0.s * (Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]) / g.d0));
      const f = s / g.t0.s;
      setTransform({ s, tx: m[0] - (g.m0[0] - g.t0.tx) * f, ty: m[1] - (g.m0[1] - g.t0.ty) * f });
    }
  };
  const onPointerUp = (event) => {
    const g = gesture.current;
    const point = pointers.current.get(event.pointerId);
    pointers.current.delete(event.pointerId);
    if (pointers.current.size > 0) {
      const rem = [...pointers.current.values()][0];
      gesture.current = { t0: live.current, moved: true, notifiedPan: true, p0: rem, lastPt: rem, lastT: performance.now(), vx: 0, vy: 0, m0: null, d0: null };
      return;
    }
    gesture.current = null;
    if (g && !g.moved && point) {
      const t = live.current;
      const qx = (point[0] - t.tx) / t.s, qy = (point[1] - t.ty) / t.s;
      let best = null, bestD = (24 / t.s) ** 2;
      for (const [i, x, y] of near) {
        const d = (x - qx) ** 2 + (y - qy) ** 2;
        if (d < bestD) { best = i; bestD = d; }
      }
      if (best != null) {
        lastTap.current = null;
        setPin(null);
        onSelect?.(stations.id[best]);
      } else {
        const now = Date.now();
        const prev = lastTap.current;
        if (prev && now - prev.at < 280 && Math.hypot(prev.x - point[0], prev.y - point[1]) < 28) {
          lastTap.current = null;
          setPin(null);
          zoomAt(1.75, point[0], point[1]);
          setTimeout(commit, 0);
          return;
        }
        lastTap.current = { at: now, x: point[0], y: point[1] };
        if (selected && onClearSelect) {
          setPin(null);
          onClearSelect();
        } else if (onPin) {
          setPin(unproject(v, qx, qy));
        }
      }
      commit();
      return;
    }
    const speed = g ? Math.hypot(g.vx, g.vy) : 0;
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (g && g.moved && !g.m0 && !reduced && speed >= 0.25 && speed <= 4 && typeof requestAnimationFrame === 'function') {
      const startTx = live.current.tx;
      const startTy = live.current.ty;
      const scale = live.current.s;
      const glideX = Math.max(-180, Math.min(180, g.vx * 110));
      const glideY = Math.max(-180, Math.min(180, g.vy * 110));
      const tStart = performance.now();
      const duration = 220;
      const step = (now) => {
        const p = Math.min(1, (now - tStart) / duration);
        const ease = 1 - (1 - p) ** 3;
        setTransform({ s: scale, tx: startTx + glideX * ease, ty: startTy + glideY * ease });
        if (p < 1) {
          inertiaRaf.current = requestAnimationFrame(step);
        } else {
          inertiaRaf.current = null;
          commit();
        }
      };
      inertiaRaf.current = requestAnimationFrame(step);
      return;
    }
    commit();
  };

  const onWheel = (event) => {
    event.preventDefault();
    const [cx, cy] = svgPoint(event);
    zoomAt(Math.exp(-event.deltaY * 0.0015), cx, cy);
    clearTimeout(wheelTimer.current);
    wheelTimer.current = setTimeout(commit, 180);
  };
  useEffect(() => {
    const node = svg.current;
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
  });
  const button = (factor) => { zoomAt(factor); setTimeout(commit, 0); };
  const onKeyDown = (event) => {
    const step = 40;
    const moves = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    if (moves[event.key]) {
      event.preventDefault();
      setTransform((t) => ({ ...t, tx: t.tx + moves[event.key][0], ty: t.ty + moves[event.key][1] }));
      setTimeout(commit, 0);
    } else if (event.key === '+' || event.key === '=') button(1.5);
    else if (event.key === '-') button(1 / 1.5);
  };
  const flyTo = useCallback((next) => {
    setTransform({ tx: 0, ty: 0, s: 1 });
    setView((old) => ({ ...old, ...next, r: clampR(next.r ?? old.r) }));
  }, [setTransform]);

  // Recenter when starting point changes (unless a fit overrides it).
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (!home) return;
    setPin(null);
    flyTo({ lat: home.lat, lng: home.lng });
  }, [home?.lat, home?.lng, flyTo]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fit routes or trip legs cleanly between top controls and bottom sheet.
  useEffect(() => {
    if (!fit?.points?.length) return;
    flyTo(fitView(fit.points, w, h, inset));
  }, [fit?.key, w, h]); // eslint-disable-line react-hooks/exhaustive-deps

  const marked = useMemo(() => new Set(highlight), [highlight]);
  const routeIds = useMemo(() => new Set(routes?.to.map((t) => t.id) ?? []), [routes]);
  const tripStartId = trip?.start?.station_id ?? null;
  const tripEndId = trip?.end?.station_id ?? null;
  const tripAltIds = useMemo(() => new Set(trip?.altIds ?? []), [trip]);
  const hasFocusOverlay = Boolean(routes || trip);

  const selectedCoords = useMemo(() => {
    if (!selected) return null;
    const idx = stations.id.indexOf(selected);
    return idx >= 0 ? { lat: stations.lat[idx], lng: stations.lng[idx] } : null;
  }, [selected, stations]);

  const dot = Math.min(9.5, Math.max(3.5, 9 * (700 / view.r)));
  const width = Math.min(1.6, Math.max(0.45, 700 / view.r));
  const noun = COUNTED[need];

  const [hx, hy] = home ? project(v, home.lng, home.lat) : [null, null];
  const [yx, yy] = you ? project(v, you.lng, you.lat) : [null, null];
  const [px, py] = pin ? project(v, pin.lng, pin.lat) : [null, null];
  const away = you && home && !sameSpot(you, home);
  const homeOverSelected = selectedCoords && sameSpot(home, selectedCoords);
  const [fx, fy] = routes ? project(v, routes.from.lng, routes.from.lat) : [null, null];

  // Build collision-free pills and station name labels.
  // On a map too short to leave a gap, the whole of it.
  const [top, bottom] = useMemo(() => {
    const from = Math.max(6, inset.top ?? 0), to = h * (1 - (inset.bottom ?? 0)) - 6;
    return to - from < 80 ? [6, h - 6] : [from, to];
  }, [h, inset.bottom, inset.top]);
  const { placedPills, placedLabels, occupied, tripGeometry } = useMemo(() => {
    const reserved = [];
    const pills = [];
    const labels = [];
    const byId = new Map();
    for (const [i, x, y] of near) byId.set(stations.id[i], { i, x, y });

    let geometry = null;
    if (trip && trip.start && trip.end) {
      const [ox, oy] = project(v, trip.origin.lng, trip.origin.lat);
      const [sx, sy] = project(v, trip.start.lng, trip.start.lat);
      const [ex, ey] = project(v, trip.end.lng, trip.end.lat);
      const [dx, dy] = project(v, trip.destination.lng, trip.destination.lat);
      geometry = { ox, oy, sx, sy, ex, ey, dx, dy };
      reserved.push(
        { x1: sx - 14, y1: sy - 14, x2: sx + 14, y2: sy + 14 },
        { x1: ex - 14, y1: ey - 14, x2: ex + 14, y2: ey + 14 },
      );
      pills.push({
        id: 'trip-ride', x: (sx + ex) / 2, y: (sy + ey) / 2 + 24,
        label: `${mins(trip.ride_min)} ride`, best: true, tone: 'go', force: true,
      });
      labels.push(
        { id: trip.start.station_id, x: sx, y: sy, text: trip.start.station, force: true, role: 'start' },
        { id: trip.end.station_id, x: ex, y: ey, text: trip.end.station, force: true, role: 'end' },
      );
    } else if (routes) {
      const ordered = [...routes.to].sort((a, b) => Number(Boolean(b.best)) - Number(Boolean(a.best)));
      for (const t of ordered) {
        const [x, y] = project(v, t.lng, t.lat);
        reserved.push({ x1: x - 12, y1: y - 12, x2: x + 12, y2: y + 12 });
        // Skip redundant "Here" pill on top of an already-selected available station dot.
        if (t.id === selected && t.label === 'Here') continue;
        pills.push({ id: t.id, x, y, label: t.label, best: t.best, tone: t.tone, force: Boolean(t.best) });
      }
      if (selected && byId.has(selected)) {
        const s = byId.get(selected);
        labels.push({ id: selected, x: s.x, y: s.y, text: stations.name[s.i], force: true });
      }
      // The best pick is always named; the others once there is room.
      for (const t of ordered) {
        if (t.id === selected || !byId.has(t.id) || (!t.best && view.r > STATION_NAMES_BELOW_R)) continue;
        const s = byId.get(t.id);
        labels.push({ id: t.id, x: s.x, y: s.y, text: stations.name[s.i], force: Boolean(t.best) });
      }
    } else if (selected && byId.has(selected)) {
      const s = byId.get(selected);
      reserved.push({ x1: s.x - 13, y1: s.y - 13, x2: s.x + 13, y2: s.y + 13 });
      labels.push({ id: selected, x: s.x, y: s.y, text: stations.name[s.i], force: true });
    }

    const placed = placeAnnotations(pills, labels, reserved, w, top, bottom);
    return { ...placed, tripGeometry: geometry };
  }, [near, routes, selected, stations, trip, v, view.r, w, top, bottom]);
  // Street names give way to what the rider asked about.
  const streetNames = useMemo(
    () => names.filter((n) => { const box = nameBox(n); return !occupied.some((o) => overlaps(box, o)); }),
    [names, occupied],
  );

  const isDim = (id) => hasFocusOverlay && !(routeIds.has(id) || id === selected || id === tripStartId || id === tripEndId || tripAltIds.has(id));
  const isCounted = (id) => !isDim(id) && (tripGeometry
    ? id === tripStartId || id === tripEndId || (tripAltIds.has(id) && view.r <= 400)
    : marked.has(id) || routeIds.has(id) || id === selected || view.r <= 520);
  // Whether any count is in view, so the page knows if they need explaining.
  const counts = near.some(([i, x, y]) => x > (inset.left ?? 0) && x < w && y > top && y < bottom && isCounted(stations.id[i]));
  useEffect(() => { onCounts?.(counts); }, [counts, onCounts]);

  return (
    <figure className="bk-map2">
      <div className="bk-map2__frame" ref={frame}>
        <svg ref={svg} viewBox={`0 0 ${w} ${h}`} role="img" tabIndex={0} onKeyDown={onKeyDown}
          className={hasFocusOverlay ? 'has-routes' : undefined}
          aria-label={`Map of Citi Bike stations colored by ${noun}. Drag to move, pinch or scroll to zoom, tap a station to check it, or anywhere else to check from there.`}
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
          <g transform={`translate(${transform.tx} ${transform.ty}) scale(${transform.s})`} style={{ '--w': width }}>
            {paths.map(([layer, className, d]) => (
              <path key={layer} className={`bk-street ${className}`} d={d} />
            ))}
            {streetNames.map((n) => (
              <text key={`${n.text}${n.x.toFixed(0)}${n.y.toFixed(0)}`} className="bk-street-name" x={n.x} y={n.y}
                transform={`rotate(${n.deg} ${n.x} ${n.y})`} textAnchor="middle" dominantBaseline="central">{n.text}</text>
            ))}

            {tripGeometry && (
              <g className="bk-trip-lines">
                <line className="bk-route bk-route--walk" x1={tripGeometry.ox} y1={tripGeometry.oy} x2={tripGeometry.sx} y2={tripGeometry.sy} />
                <line className="bk-route bk-route--trip is-best is-ride" x1={tripGeometry.sx} y1={tripGeometry.sy} x2={tripGeometry.ex} y2={tripGeometry.ey} />
                <line className="bk-route bk-route--walk" x1={tripGeometry.ex} y1={tripGeometry.ey} x2={tripGeometry.dx} y2={tripGeometry.dy} />
              </g>
            )}

            {!tripGeometry && routes && routes.to.map((t) => {
              const [x, y] = project(v, t.lng, t.lat);
              return (
                <line key={`line-${t.id}`} className={`bk-route${t.best ? ' is-best' : ''}${t.ride ? ' is-ride' : ''}`}
                  x1={fx} y1={fy} x2={x} y2={y} style={{ stroke: TONE[t.tone] ?? TONE.unknown }} />
              );
            })}

            {near.map(([i, x, y]) => {
              const id = stations.id[i];
              const isTripStart = id === tripStartId;
              const isTripEnd = id === tripEndId;
              const isTripAlt = tripAltIds.has(id);
              const stationNeed = isTripEnd ? 'dock' : isTripStart ? (trip?.ebike ? 'ebike' : 'bike') : need;
              const lvl = level(stations, i, stationNeed);
              const dim = isDim(id);
              const labeled = isCounted(id);
              const r = isTripStart || isTripEnd || id === selected ? 13 : labeled ? 11 : isTripAlt ? Math.max(dot, 6) : dot;
              const classes = [
                'bk-dot',
                id === selected ? 'is-selected' : '',
                marked.has(id) ? 'is-marked' : '',
                isTripStart ? 'is-trip-start' : '',
                isTripEnd ? 'is-trip-end' : '',
                dim ? 'is-dim' : '',
                lvl === 'low' ? 'is-low' : '',
              ].filter(Boolean).join(' ');
              return (
                <g key={id} className={classes}>
                  {(id === selected || isTripStart || isTripEnd) && (
                    <circle className="bk-dot__halo" cx={x} cy={y} r={r + 5} />
                  )}
                  {lvl === 'unknown'
                    ? <circle className="bk-local__unknown" cx={x} cy={y} r={r - 1} />
                    : <circle cx={x} cy={y} r={r} fill={STYLE[lvl].color} />}
                  {labeled && <text className={lvl === 'unknown' ? 'is-hollow' : undefined} style={{ fill: STYLE[lvl].ink }} x={x} y={y + 4} textAnchor="middle">{stations[COUNT[stationNeed]][i]}</text>}
                </g>
              );
            })}

            {placedLabels.map((l) => (
              <text key={`lbl-${l.id}`} className={`bk-dot__name${l.role ? ` is-${l.role}` : ''}`}
                x={l.lx} y={l.ly} textAnchor="middle">{l.text}</text>
            ))}

            {placedPills.map((p) => (
              <g key={`pill-${p.id}`} className={`bk-pill-time${p.best ? ' is-best' : ''}`} transform={`translate(${p.px} ${p.py})`}>
                <rect x={-p.half} y={-10} width={p.half * 2} height={20} rx={10} style={{ fill: p.best ? TONE[p.tone] : undefined }} />
                <text textAnchor="middle" y={4}>{p.label}</text>
              </g>
            ))}

            {tripGeometry && (
              <>
                {!sameSpot(trip.origin, trip.start) && (
                  <circle className="bk-local__you" cx={tripGeometry.ox} cy={tripGeometry.oy} r="6.5" />
                )}
                {!sameSpot(trip.destination, trip.end) && (
                  <path className="bk-local__dest" d={`M${tripGeometry.dx} ${tripGeometry.dy}l-7 -15a8 8 0 1 1 14 0z`} />
                )}
              </>
            )}

            {!tripGeometry && away && (
              <>
                {watching && <circle className="bk-local__you-pulse" cx={yx} cy={yy} r="14" />}
                <circle className="bk-local__you" cx={yx} cy={yy} r="7" />
              </>
            )}
            {!tripGeometry && home && !homeOverSelected && (away || !you
              ? <path className="bk-local__from" d={`M${hx} ${hy}l-7 -14a8 8 0 1 1 14 0z`} />
              : (
                <>
                  {watching && <circle className="bk-local__you-pulse" cx={hx} cy={hy} r="14" />}
                  <circle className="bk-local__you" cx={hx} cy={hy} r="7" />
                </>
              ))}
            {pin && <path className="bk-local__pin" d={`M${px} ${py}l-7 -14a8 8 0 1 1 14 0z`} />}
          </g>
        </svg>

        <div className="bk-map2__controls">
          {geo && onLocate && <LocateButton geo={geo} locate={onLocate} watching={watching} compact />}
          <button type="button" onClick={() => button(1.5)} aria-label="Zoom in"><Plus size={18} aria-hidden="true" /></button>
          <button type="button" onClick={() => button(1 / 1.5)} aria-label="Zoom out"><Minus size={18} aria-hidden="true" /></button>
          {home && !trip && (
            <button type="button" onClick={() => flyTo({ lat: home.lat, lng: home.lng, r: 700 })} aria-label="Back to the starting point">
              <MapPin size={18} aria-hidden="true" />
            </button>
          )}
        </div>

        {pin && (
          <div className="bk-pin-pop"
            style={{
              left: `${(Math.min(w - 110, Math.max(110, transform.s * px + transform.tx)) / w) * 100}%`,
              top: `${((transform.s * py + transform.ty) / h) * 100}%`,
            }}>
            <button type="button" className="bk-chip-btn"
              onClick={() => { onPin({ lat: Number(pin.lat.toFixed(5)), lng: Number(pin.lng.toFixed(5)) }); setPin(null); }}>
              <MapPin size={15} aria-hidden="true" /> Check nearby
            </button>
            {onPlanPin && (
              <button type="button" className="bk-chip-btn bk-chip-btn--primary"
                onClick={() => { onPlanPin({ name: 'Dropped pin', lat: Number(pin.lat.toFixed(5)), lng: Number(pin.lng.toFixed(5)) }); setPin(null); }}>
                <Navigation size={15} aria-hidden="true" /> Plan trip here
              </button>
            )}
          </div>
        )}
        {streets && <p className="bk-map2__credit">© OpenStreetMap</p>}
      </div>
    </figure>
  );
}
