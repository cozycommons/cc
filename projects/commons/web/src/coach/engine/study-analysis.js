// All times use the replay's round clock. The bearing moves with both players.
export const wrap = angle => ((angle % 360) + 540) % 360 - 180;
export function nearest(rows, t) {
  if (!rows?.length) return null;
  let lo = 0, hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid][0] < t) lo = mid + 1;
    else hi = mid;
  }
  const row = lo && t - rows[lo - 1][0] < rows[lo][0] - t ? rows[lo - 1] : rows[lo];
  return Math.abs(row[0] - t) <= 0.15 ? row : null;
}

export function measure(r, me, enemy, t, shot) {
  const a = nearest(r.tracks[me], t), b = nearest(r.tracks[enemy], t);
  if (!a || !b) return null;
  const dx = b[1] - a[1], dy = b[2] - a[2], dz = b[3] - a[3];
  const yaw = shot?.[7] ?? a[4], pitch = shot?.[8] ?? a[5];
  const bearing = Math.atan2(dy, dx) * 180 / Math.PI;
  const elevation = Math.atan2(dz, Math.hypot(dx, dy)) * 180 / Math.PI;
  const x = wrap(yaw - bearing), y = pitch - elevation;
  return { t, yaw, bearing, elevation, x, y, error: Math.hypot(x, y),
    speed: a[7] == null ? null : a[7] / 100, other: b[7] == null ? null : b[7] / 100 };
}

export function fights(r) {
  return (r.intel?.fights || []).filter(f => f.enemy && r.tracks[f.me]?.length && r.tracks[f.enemy]?.length);
}

export function sightOffset(clip, at) {
  const metrics = clip?.metrics_json || {};
  const v = at?.y ?? metrics.sight_v_deg;
  if (metrics.height_difference) return metrics.height_difference;
  if (!Number.isFinite(v)) return '';
  if (Math.abs(v) >= 3 && at?.elevation * v < 0 && Math.abs(at.elevation) >= Math.abs(v) / 2) {
    return at.elevation > 0 ? 'above you' : 'below you';
  }
  return Math.abs(v) <= 1 ? 'head height' : Math.abs(v).toFixed(1) + '° ' + (v < 0 ? 'low' : 'high');
}

export function analyze(r, f, clip) {
  const { me, enemy, t, enemy_saw: sight } = f;
  // An earlier encounter with the same player isn't evidence of this peek.
  const measured = clip?.metrics_json?.sight_in_round_ms;
  const contact = Number.isFinite(measured) && measured / 1000 >= r.start && measured / 1000 <= t + .005
    ? Math.min(t, measured / 1000)
    : !sight?.smoked && sight?.you_t != null && t - sight.you_t <= 3.5 && sight.you_t <= t
    ? sight.you_t : null;
  const start = contact ?? Math.max(r.start, t - 1.6);
  const shots = r.shots.filter(s => s[1] === me && s[0] >= start && s[0] <= t + 0.01);
  const hit = shots.findIndex(s => s[12]?.some(h => h.victim === enemy && h.damage > 0));
  const first = shots[0], at = contact == null ? null : measure(r, me, enemy, contact);
  const fire = first && measure(r, me, enemy, first[0], first);
  // Only include a flash that actually set up this duel (within 3.5 s before contact), keeping clips tight.
  const flash = r.flashes.filter(a => a.player === me && a.t <= t && a.t >= start - 3.5).at(-1);
  const from = Math.max(r.start, Math.min(start - 1.0, flash ? flash.t - 0.55 : Infinity));
  const to = Math.min(r.end, t + 0.65);
  const marks = [];
  function mark(label, time) {
    if (time == null || time < from || time > to) return;
    const same = marks.find(m => Math.abs(m.t - time) < 0.015);
    if (same) same.label += " / " + label;
    else marks.push({ label, t: time });
  }
  mark("Throw", flash?.t);
  mark("Pop", flash?.pop?.[0]);
  mark("Contact", contact);
  mark("Shot", first?.[0]);
  mark("Hit", shots[hit]?.[0]);
  mark(f.kind === "death" ? "Death" : "Kill", t);
  marks.sort((a, b) => a.t - b.t);
  const trace = [];
  for (let ms = Math.round(start * 1000); ms <= Math.round(t * 1000); ms += 20) {
    const sample = measure(r, me, enemy, ms / 1000);
    if (sample) trace.push(sample);
  }
  return { ...f, contact, at, fire, trace, shots, hit, flash, from, to, start, marks };
}

export function correction(at, fire) {
  if (!at || !fire) return null;
  const turn = wrap(fire.yaw - at.yaw), shift = wrap(fire.bearing - at.bearing);
  if (Math.max(Math.abs(turn), Math.abs(shift), Math.abs(at.x)) > 75) return null;
  const side = fire.x > 0 ? "right" : "left";
  let result = Math.abs(fire.x) < 0.3 ? "Nearly centered horizontally" :
    Math.abs(fire.x).toFixed(1) + "° " + side + " at the shot";
  if (Math.abs(at.x) > 0.5 && Math.abs(fire.x) > 0.5 && turn * at.x < 0) {
    if (at.x * fire.x < 0) result = "Crossed the target line · " + result;
    else if (Math.abs(fire.x) < Math.abs(at.x)) result = "Still short · " + result;
  }
  return { turn, shift, result };
}

// Give every chapter equal width, keeping playback on the real clock.
export function timeline({ from, to, marks }) {
  const times = [from, ...marks.map(m => m.t).filter(t => t > from && t < to), to];
  const stops = times.map((_, i) => i / (times.length - 1));
  function map(value, a, b) {
    if (value <= a[0]) return b[0];
    const i = a.findIndex(v => v >= value);
    if (i < 0) return b.at(-1);
    return b[i - 1] + (value - a[i - 1]) / (a[i] - a[i - 1]) * (b[i] - b[i - 1]);
  }
  return { position: t => map(t, times, stops), time: pos => map(pos, stops, times) };
}

// Isolated flash clips have no duel to supply an opponent. Select by recorded
// team and track availability, including players who avoided the blind.
export function flashPerspectives(round, flash) {
  if (!flash?.pop || !round.players[flash.player]) return [];
  const t=flash.pop[0], team=round.players[flash.player].team;
  return Object.entries(round.players)
    .filter(([id,p])=>p.team!==team && nearest(round.tracks[id],t) &&
      !round.kills.some(k=>k.victim===id && k.t<=t))
    .map(([id,p])=>({id,agent:p.agent,hit:flash.hits.find(h=>h.player===id && h.seconds>0)}))
    .sort((a,b)=>(b.hit?.seconds||0)-(a.hit?.seconds||0));
}
