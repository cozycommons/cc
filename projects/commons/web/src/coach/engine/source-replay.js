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

export function stateAt(rows, t) {
  const lo = upperBound(rows, t);
  if (!lo) return null;
  const [time, weapon, hp, armor, helmet, scoped, flashDuration, place, defuser, defusing, money = null, fov = null] = rows[lo - 1];
  return { time, weapon, hp, armor, helmet, scoped, flashDuration, place, defuser, defusing, money, fov };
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
export function nameplateSlot(x, y, width, height, w, h, blocked) {
  const half = width / 2;
  if (width + 20 > w || height + 90 > h) return null;
  const cx = Math.max(10 + half, Math.min(w - 10 - half, x));
  const cy = Math.max(42 + height, Math.min(h - 48, y));
  const candidates = [[cx, cy]];
  for (const b of blocked) {
    candidates.push([cx, b.top - 3], [cx, b.bottom + 3 + height],
      [b.left - half - 3, cy], [b.right + half + 3, cy]);
  }
  let best = null;
  for (const [u, v] of candidates) {
    const shift = Math.hypot(u - x, v - y);
    if (shift > 64 || (best && shift >= best.shift)) continue;
    const left = u - half, right = u + half, top = v - height, bottom = v;
    if (left < 10 || right > w - 10 || top < 42 || bottom > h - 48) continue;
    if (blocked.some(b => left < b.right + 2 && right > b.left - 2 && top < b.bottom + 2 && bottom > b.top - 2)) continue;
    best = { x: u, y: v, left, right, top, bottom, shift };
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
export function gaitTrack(id, rows) {
  let hash = 0;
  for (const ch of id) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
  let phase = (hash >>> 0) / 2 ** 32 * 2 * Math.PI;
  const keys = rows.map(([t, x, y], i) => {
    if (i) {
      const [prev, px, py] = rows[i - 1], dt = t - prev;
      if (dt > 0) phase += dt * (5 + Math.min(9, 1.45 * Math.hypot(x - px, y - py) / dt));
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

// Sample the original ticks separately. Exact shot keys can replace nearby
// view angles, but must never erase a measured punch (including a true zero).
export function punchAt(rows, t) {
  const i = upperBound(rows, t);
  const a = rows[i - 1], b = rows[i];
  // Only called for tracks with punch data. demo-cli omits zero pairs.
  if (!a) return null;
  const yaw = a[7] ?? 0, pitch = a[8] ?? 0;
  if (!b || b[0] - a[0] > 0.5) return [yaw, pitch];
  const f = (t - a[0]) / (b[0] - a[0]);
  return [yaw + ((b[7] ?? 0) - yaw) * f, pitch + ((b[8] ?? 0) - pitch) * f];
}

// The shot carries the burst index computed by the replay's aim track.
// A measured offset is already cumulative, so never sum it across a burst.
export function recoilAt(t, measured, shot, hit, armor) {
  let [yaw, pitch] = measured ?? [0, 0];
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
  return { yaw, pitch, roll: pulse * strength * 0.009, pulse };
}

export function viewMotion(aimAt, t, now) {
  const prev = aimAt(t - 0.08), before = aimAt(t - 0.2);
  // Remove changes in capsule height so crouching doesn't count as landing.
  const feet = k => k[3] + 9 * 0.0254 * (k[6] || 0);
  const vz = (feet(now) - feet(prev)) / 0.08;
  const falling = (feet(prev) - feet(before)) / 0.12;
  const clamp = x => Math.max(-1, Math.min(1, x));
  const dip = Math.max(0, Math.min(1, (-falling - 1.5) / 4)) * Math.max(0, 1 - Math.abs(vz) / 3);
  const middle = aimAt(t - 0.07), start = aimAt(t - 0.14);
  const distance = (a, b) => Math.hypot(a[1] - b[1], a[2] - b[2]);
  const speed = (distance(now, middle) + distance(middle, start)) / 0.14;
  return { speed, turn: clamp((now[4] - prev[4]) / 24), look: clamp((now[5] - prev[5]) / 18),
    jump: 0.018 * clamp(vz / 5) - 0.034 * dip };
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

export function bombAt(round, t) {
  let plant, event;
  for (const b of round.bomb || []) {
    if (b.t > t) break;
    if (b.action === "plant") plant = event = b;
    if (b.action === "abort_defuse") event = plant;
    if (["begin_defuse", "defuse", "explode"].includes(b.action)) event = b;
  }
  if (!event) return null;
  if (event.action === "begin_defuse") {
    const state = stateAt(round.states?.[event.player], t);
    if (state && state.time > event.t && !state.defusing) event = plant;
  }
  if (!event) return null;
  const labels = { plant: "C4 planted", begin_defuse: "Defusing", defuse: "Defused", explode: "Exploded" };
  return { action: event.action, label: labels[event.action], at: plant?.at ?? event.at, age: t - event.t };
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
