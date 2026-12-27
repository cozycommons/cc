// demo-cli emits discrete transitions separately from the sampled movement track.
function upperBound(rows, t) {
  let lo = 0, hi = rows?.length || 0;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid][0] <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function stateAt(rows, t, out = {}) {
  const lo = upperBound(rows, t);
  if (!lo) return null;
  const row = rows[lo - 1];
  out.time = row[0];
  out.weapon = row[1];
  out.hp = row[2];
  out.armor = row[3];
  out.helmet = row[4];
  out.scoped = row[5];
  out.flashDuration = row[6];
  out.place = row[7];
  out.defuser = row[8];
  out.defusing = row[9];
  out.money = row[10] ?? null;
  out.fov = row[11] ?? null;
  return out;
}

const weaponNames = {
  m4a1_silencer: "M4A1-S", m4a1: "M4A4", ak47: "AK-47", galilar: "Galil AR", sg556: "SG 553",
  ssg08: "SSG 08", scar20: "SCAR-20", usp_silencer: "USP-S", hkp2000: "P2000", glock: "Glock-18",
  deagle: "Desert Eagle", fiveseven: "Five-SeveN", tec9: "Tec-9", cz75a: "CZ75-Auto", elite: "Dual Berettas",
  revolver: "R8 Revolver", mac10: "MAC-10", mp5sd: "MP5-SD", ump45: "UMP-45", bizon: "PP-Bizon",
  nova: "Nova", mag7: "MAG-7", sawedoff: "Sawed-Off", negev: "Negev", knife: "Knife", knife_t: "Knife",
  smokegrenade: "Smoke Grenade", flashbang: "Flashbang", hegrenade: "HE Grenade", molotov: "Molotov",
  incgrenade: "Incendiary", inferno: "Fire", decoy: "Decoy", world: "World",
};

export function weaponName(raw) {
  const key = raw?.toLowerCase().replace(/^weapon_/, "") || "";
  return weaponNames[key] ?? key.replaceAll("_", " ").toUpperCase();
}

export function placeName(raw) {
  return (raw || "").replaceAll("_", " ").replace(/([a-z])([A-Z])|([A-Z])(?=[A-Z][a-z])/g,
    (_, lower, upper, acronym) => acronym ? acronym + " " : lower + " " + upper);
}

export function roundWeapons(round) {
  const names = new Set();
  for (const rows of Object.values(round.states || {})) for (const row of rows) names.add(row[1]);
  for (const row of round.shots) names.add(row[10]);
  for (const kill of round.kills) names.add(kill.weapon);
  return [...names].filter(Boolean);
}

// Source's damage rows can identify a victim even without impact coordinates.
// A linked row can arrive after its shot, so seeking must gate both timestamps.
export function burstVictim(round, player, burst, t) {
  const first = burst[0];
  if (!first) return null;
  const hit = burst.findLast(s => s.t <= t && s.impacts?.some(h => h.victim));
  const damage = round.damage?.findLast(d => {
    if (d.attacker !== player || !d.victim || d.t < first.t || d.t > t) return false;
    const shot = round.shots[d.shotIndex];
    return shot ? shot[1] === player && shot[0] >= first.t && shot[0] <= t
      : burst.some(s => s.hit && s.t === d.t);
  });
  if (damage && (!hit || damage.t >= hit.t)) return damage.victim;
  return hit?.impacts.findLast(h => h.victim).victim ?? null;
}

export function boltCycle(name, age, shot = null, states = null, t = 0) {
  if (age <= 0.16 || age >= 1.15 || !/^(weapon_)?(awp|ssg08)$/i.test(name)) return null;
  const norm = w => String(w || "").toLowerCase().replace(/^weapon_/, "");
  const gun = norm(name);
  if (shot) {
    if (shot.weapon && norm(shot.weapon) !== gun) return null;
    if (states?.length) {
      for (let i = upperBound(states, shot.t); i < states.length && states[i][0] <= t; i++) {
        if (norm(states[i][1]) !== gun) return null;
      }
    }
  }
  const arc = (start, end) => Math.sin(Math.PI * (age - start) / (end - start)) ** 2;
  return { tilt: arc(0.16, 1.15), pull: age > 0.30 && age < 0.85 ? arc(0.30, 0.85) : 0 };
}

// The anchor is the bottom centre of the label, just above the head.
// Try the nearest free edge of each obstacle before dropping a crowded label.
export function nameplateSlot(x, y, width, height, w, h, blocked, out = {}) {
  const half = width / 2;
  if (width + 20 > w || height + 90 > h) return null;
  const cx = Math.max(10 + half, Math.min(w - 10 - half, x));
  const cy = Math.max(42 + height, Math.min(h - 48, y));
  let best = null;
  candidate: for (let i = -1; i < 4 * blocked.length; i++) {
    let u = cx, v = cy;
    if (i >= 0) {
      const b = blocked[i >> 2];
      switch (i % 4) {
        case 0: v = b.top - 3; break;
        case 1: v = b.bottom + 3 + height; break;
        case 2: u = b.left - half - 3; break;
        case 3: u = b.right + half + 3; break;
      }
    }
    const shift = Math.hypot(u - x, v - y);
    if (shift > 64 || (best && shift >= best.shift)) continue;
    const left = u - half, right = u + half, top = v - height, bottom = v;
    if (left < 10 || right > w - 10 || top < 42 || bottom > h - 48) continue;
    for (const b of blocked) {
      if (left < b.right + 2 && right > b.left - 2 && top < b.bottom + 2 && bottom > b.top - 2) continue candidate;
    }
    best = out;
    out.x = u;
    out.y = v;
    out.left = left;
    out.right = right;
    out.top = top;
    out.bottom = bottom;
    out.shift = shift;
    if (!shift) break;
  }
  return best;
}

export function drawDuration(kind) {
  if (["rifle", "sniper", "machinegun"].includes(kind)) return 0.85;
  return kind === "smg" || kind === "shotgun" ? 0.60 : 0.50;
}

// Integrate stride rate once per track so speed changes don't reset the cycle
// or multiply a small speed difference by the entire elapsed round.
export function gaitTrack(id, rows, unitsPerMetre = 1) {
  let hash = 0;
  for (const ch of id) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
  let phase = (hash >>> 0) / 2 ** 32 * 2 * Math.PI;
  const keys = rows.map(([t, x, y], i) => {
    if (i) {
      const [prev, px, py] = rows[i - 1], dt = t - prev;
      if (dt > 0) phase += dt * (5 + Math.min(9, 1.45 * Math.hypot(x - px, y - py) / (dt * unitsPerMetre)));
    }
    return [t, phase];
  });
  return t => {
    const i = upperBound(keys, t);
    if (!i || i === keys.length) return keys[i ? i - 1 : 0][1];
    const [a, start] = keys[i - 1], [b, end] = keys[i];
    return start + (end - start) * (t - a) / (b - a);
  };
}

export function deployAge(rows, t) {
  let i = upperBound(rows, t) - 1;
  // A place or health change during the draw must not restart it.
  while (i > 0 && t - rows[i][0] < 0.85) {
    if (rows[i - 1][1] !== rows[i][1]) return t - rows[i][0];
    --i;
  }
  return Infinity;
}

export function verticalFov(horizontal) {
  return 360 / Math.PI * Math.atan(0.75 * Math.tan(horizontal * Math.PI / 360));
}

export function scopeFov(state) {
  if (!state || state.hp === 0) return null;
  if (state.fov > 0 && state.fov < 90) return state.fov;
  if (!state.scoped) return null;
  return /^(weapon_)?(aug|sg556)$/i.test(state.weapon) ? 45 : 40;
}

function copyKey(key, out) {
  for (let i = 0; i < key.length; i++) out[i] = key[i];
  out.length = key.length;
  return out;
}

const slope = (d0, h0, d1, h1) => d0 * d1 <= 0 ? 0 : (3 * (h0 + h1)) / ((2 * h1 + h0) / d0 + (h1 + 2 * h0) / d1);

// Monotone cubic keeps flicks from overshooting. Hold the last key across
// large gaps and clamp at a fall so the camera doesn't follow into the void.
export function evalView(track, t, out = [], unitsPerMetre = 1) {
  const K = track?.keys;
  if (!K?.length) return null;
  const tc = track.clampT != null ? Math.min(t, track.clampT) : t;
  if (tc <= K[0][0]) return copyKey(K[0], out);
  if (tc >= K[K.length - 1][0]) return copyKey(K[K.length - 1], out);
  let lo = 0, hi = K.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (K[mid][0] <= tc) lo = mid; else hi = mid; }
  const a = K[lo], b = K[hi], h = b[0] - a[0];
  if (h <= 0) return copyKey(a, out);
  const tpJump = 4.5 * unitsPerMetre;
  const stepDist2d = Math.hypot(b[1] - a[1], b[2] - a[2]);
  // Snap cleanly across teleport jumps instead of flying the POV camera through solid walls.
  if (stepDist2d >= tpJump) return copyKey(tc < b[0] ? a : b, out);
  if (h > 0.5) {
    if (h > 3.0 || stepDist2d > 3 * unitsPerMetre) return copyKey(a, out);
    const f = (tc - a[0]) / h;
    out[0] = tc;
    for (let c = 1; c <= 5; c++) out[c] = a[c] + (b[c] - a[c]) * f;
    out[6] = (a[6] || 0) + ((b[6] || 0) - (a[6] || 0)) * f;
    out.length = 7;
    return out;
  }
  const prevKey = K[lo - 1];
  const nextKey = K[hi + 1];
  const p = prevKey && a[0] - prevKey[0] <= 0.5 && Math.hypot(a[1] - prevKey[1], a[2] - prevKey[2]) < tpJump ? prevKey : null;
  const q = nextKey && nextKey[0] - b[0] <= 0.5 && Math.hypot(nextKey[1] - b[1], nextKey[2] - b[2]) < tpJump ? nextKey : null;
  const f = (tc - a[0]) / h, f2 = f * f, f3 = f2 * f;
  out[0] = tc;
  for (let c = 1; c <= 5; c++) {
    const d = (b[c] - a[c]) / h;
    const m0 = p ? slope((a[c] - p[c]) / (a[0] - p[0]), a[0] - p[0], d, h) : d;
    const m1 = q ? slope(d, h, (q[c] - b[c]) / (q[0] - b[0]), q[0] - b[0]) : d;
    out[c] = (2 * f3 - 3 * f2 + 1) * a[c] + (f3 - 2 * f2 + f) * h * m0 + (3 * f2 - 2 * f3) * b[c] + (f3 - f2) * h * m1;
  }
  out[6] = (a[6] || 0) * (1 - f) + (b[6] || 0) * f;
  out.length = 7;
  return out;
}

export function evalAim(track, t, out = [], unitsPerMetre = 1) {
  const view = evalView(track, t, out, unitsPerMetre);
  if (view && track.ticks) punchAt(track.ticks, t, view, 7);
  return view;
}

// Sample the original ticks separately. Exact shot keys can replace nearby
// view angles, but must never erase a measured punch (including a true zero).
export function punchAt(rows, t, out = [], offset = 0) {
  const i = upperBound(rows, t);
  const a = rows[i - 1], b = rows[i];
  // Only called for tracks with punch data. demo-cli omits zero pairs.
  if (!a) return null;
  const yaw = a[7] ?? 0, pitch = a[8] ?? 0;
  out[offset] = yaw;
  out[offset + 1] = pitch;
  if (b && b[0] - a[0] <= 0.5) {
    const f = (t - a[0]) / (b[0] - a[0]);
    out[offset] += ((b[7] ?? 0) - yaw) * f;
    out[offset + 1] += ((b[8] ?? 0) - pitch) * f;
  }
  out.length = offset + 2;
  return out;
}

// The shot carries the burst index computed by the replay's aim track.
// A measured offset is already cumulative, so never sum it across a burst.
export function recoilAt(t, measured, shot, hit, armor, out = {}) {
  let yaw = measured?.[0] ?? 0, pitch = measured?.[1] ?? 0;
  const age = t - shot?.t;
  if (!measured && age >= 0 && age < 1) {
    const dy = ((shot.yaw - shot.viewYaw + 540) % 360 + 360) % 360 - 180;
    const dp = shot.pitch - shot.viewPitch;
    const decay = Math.exp(-5 * age);
    if (dy || dp) {
      yaw = dy * 0.5 * decay;
      pitch = dp * 0.5 * decay;
    } else if (!/knife|c4|grenade|flashbang|molotov|decoy/i.test(shot.weapon)) {
      const scale = /awp|ssg08|deagle|nova|xm1014|mag7|sawedoff/i.test(shot.weapon) ? 1.65
        : /glock|usp|p250|hkp2000|tec9|cz75|elite|fiveseven|mp[579]|mac10|p90|bizon|ump/i.test(shot.weapon) ? 0.55 : 1;
      const burst = Math.min(shot.n, 9);
      pitch = scale * (0.85 + 0.48 * (burst - 1)) * decay;
      yaw = Math.sin(shot.n * 1.7) * 0.12 * burst * scale * decay;
    }
  }
  const since = t - hit?.t;
  const pulse = since >= 0 && since < 0.65 ? Math.exp(-7 * since) : 0;
  const strength = hit?.part === "head" ? 2.4 : armor || hit?.armorDamage ? 0.35 : 1.4;
  if (!measured) pitch += pulse * strength;
  out.yaw = yaw;
  out.pitch = pitch;
  out.roll = pulse * strength * 0.009;
  out.pulse = pulse;
  return out;
}

const feet = k => k[3] + 9 * 0.0254 * (k[6] || 0);
const clamp = x => Math.max(-1, Math.min(1, x));
const distance = (a, b) => Math.hypot(a[1] - b[1], a[2] - b[2]);

export function viewMotion(aimAt, t, now, out = {}, scratch = [[], []]) {
  const prev = aimAt(t - 0.08, scratch[0]), before = aimAt(t - 0.2, scratch[1]);
  // Remove changes in capsule height so crouching doesn't count as landing.
  const vz = (feet(now) - feet(prev)) / 0.08;
  const falling = (feet(prev) - feet(before)) / 0.12;
  const dip = Math.max(0, Math.min(1, (-falling - 1.5) / 4)) * Math.max(0, 1 - Math.abs(vz) / 3);
  out.turn = clamp((now[4] - prev[4]) / 24);
  out.look = clamp((now[5] - prev[5]) / 18);
  out.jump = 0.018 * clamp(vz / 5) - 0.034 * dip;
  const middle = aimAt(t - 0.07, scratch[0]), start = aimAt(t - 0.14, scratch[1]);
  out.speed = (distance(now, middle) + distance(middle, start)) / 0.14;
  return out;
}

export function blindWindows(round) {
  const windows = [...(round.blinds || [])];
  // flash_duration can stay latched through unrelated weapon and place changes.
  // Use its leading edge only when the demo has no matching player_blind event.
  for (const [victim, rows] of Object.entries(round.states || {})) {
    let previous = 0;
    for (const row of rows) {
      const t = row[0], seconds = row[6];
      if (seconds > previous && !windows.some(b => b.victim === victim && t >= b.t - 0.1 && t <= b.t + b.seconds)) {
        windows.push({ t, seconds, victim });
      }
      previous = seconds;
    }
  }
  return windows;
}

const bombLabels = { plant: "C4 planted", begin_defuse: "Defusing", defuse: "Defused", explode: "Exploded" };

export function bombAt(round, t, out = {}, stateScratch) {
  if (!round.bomb?.length) return null;
  let plant, event;
  for (const b of round.bomb) {
    if (b.t > t) break;
    if (b.action === "plant") plant = event = b;
    if (b.action === "abort_defuse") event = plant;
    if (b.action === "begin_defuse" || b.action === "defuse" || b.action === "explode") event = b;
  }
  if (!event) return null;
  if (event.action === "begin_defuse") {
    const state = stateAt(round.states?.[event.player], t, stateScratch);
    if (state && state.time > event.t && !state.defusing) event = plant;
  }
  if (!event) return null;
  out.action = event.action;
  out.label = bombLabels[event.action];
  out.at = plant?.at ?? event.at;
  out.age = t - event.t;
  return out;
}

export function killTags(k) {
  return [k.headshot && "Headshot", k.penetrated > 0 && "Wallbang", k.noscope && "No scope",
    k.throughSmoke && "Through smoke", k.attackerBlind && "Blinded"].filter(Boolean).join(" · ");
}

export function radarUV({ posX, posY, scale, size }, x, y) {
  return [(x / 0.0254 - posX) / (scale * size), (posY + y / 0.0254) / (scale * size)];
}

export function radarLevel(levels, feet) {
  const z = feet / 0.0254;
  return levels.find(l => z >= l.minZ && z < l.maxZ) || levels.find(l => l.name === "default") || levels[0];
}

export function rosterSlots(round, myTeam = null) {
  const players = round?.players || {};
  const tracks = round?.tracks || {};
  const teamNames = [...new Set(Object.values(players).map(p => p?.team).filter(Boolean))];
  let sides = ["CT", "T"];
  if (!teamNames.includes("CT") && !teamNames.includes("T") && teamNames.length) {
    const left = myTeam && teamNames.includes(myTeam) ? myTeam : teamNames[0];
    const right = teamNames.find(t => t !== left) || "";
    sides = right ? [left, right] : [left];
  }
  return sides.flatMap((team, side) => Object.keys(players)
    .filter(id => players[id]?.team === team && tracks[id]?.length)
    .sort((a, b) => Number(Boolean(players[b]?.me)) - Number(Boolean(players[a]?.me)))
    .map((id, i) => ({
      id,
      team,
      slotSide: side === 0 ? "CT" : "T",
      key: i < 5 ? String((side * 5 + i + 1) % 10) : "",
    })));
}

export function allowedEmbedOrigin(origin, ownOrigin) {
  if (!origin || origin === "null") return false;
  if (ownOrigin && origin === ownOrigin) return true;
  try {
    const { protocol, hostname } = new URL(origin);
    if (protocol !== "http:" && protocol !== "https:") return false;
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname.endsWith(".ts.net");
  } catch {
    return false;
  }
}
