const flashes = {
  kayo_flash_drive_overhand: "FLASH/drive · overhand",
  kayo_flash_drive_underhand: "FLASH/drive · underhand",
  skye_guiding_light: "Guiding Light",
  hush_flashbulb_overhand: "Flashbulb · overhand",
  hush_flashbulb_underhand: "Flashbulb · underhand",
  breach_flashpoint: "Flashpoint",
  phoenix_curveball_left: "Curveball · left",
  phoenix_curveball_right: "Curveball · right",
  vyse_arc_rose: "Arc Rose",
  yoru_blindside: "Blindside",
};

export function flashLabel(kind) {
  return flashes[kind] || "Flash";
}

const zones = {
  smoke: { Clove: "Ruse", Omen: "Dark Cover", Brimstone: "Sky Smoke", Jett: "Cloudburst",
    Cypher: "Cyber Cage", Astra: "Nebula", Viper: "Poison Cloud", Harbor: "Cove" },
  wall: { Sage: "Barrier Orb", Vyse: "Shear" },
  molly: { Brimstone: "Incendiary", Phoenix: "Hot Hands", Killjoy: "Nanoswarm",
    Vyse: "Razorvine", "KAY/O": "FRAG/ment", Viper: "Snake Bite" },
  knife: { "KAY/O": "ZERO/point" },
};

// Snapshot the modeled sphere at the pulse. A position inside it is not a
// suppression event. Never substitute a distant last-known position.
function scanEstimate(round, u, focus) {
  const team = round.players[focus]?.team;
  if (!team || !u.at || !Number.isFinite(u.z) || !(u.radius > 0)) return "";
  const opponents = Object.entries(round.players).filter(([, p]) => p.team && p.team !== team);
  const inside = [];
  let missing = 0;
  for (const [id, p] of opponents) {
    const row = round.tracks?.[id]?.reduce((best, r) =>
      !best || Math.abs(r[0] - u.t) < Math.abs(best[0] - u.t) ? r : best, null);
    if (!row || Math.abs(row[0] - u.t) > 0.1) { missing++; continue; }
    const distance = Math.hypot(row[1] - u.at[0], row[2] - u.at[1], row[3] - u.z);
    if (!Number.isFinite(distance)) { missing++; continue; }
    if (distance <= u.radius) inside.push(p.agent);
  }
  if (!opponents.length || missing === opponents.length) return "";
  const who = inside.length ? inside.join(", ") : "No tracked enemies";
  return who + " within ~" + u.radius / 100 + " m" + (missing ? " · partial tracks" : "");
}

// Only link a recorded impact on this victim. Shooting during the window
// alone doesn't establish who was being engaged.
export function duringBlind(round, hit) {
  if (hit.t == null || !hit.puuid || !(hit.seconds > 0)) return "";
  const victim = round.players[hit.puuid];
  if (!victim?.team) return "";
  const shot = round.shots.find(s => s[0] >= hit.t && s[0] < hit.t + hit.seconds &&
    round.players[s[1]]?.team && round.players[s[1]].team !== victim.team &&
    s[12]?.some(impact => impact.victim === hit.puuid && impact.damage > 0));
  if (!shot) return "";
  return round.players[shot[1]].agent + " hit " + victim.agent + " with " +
    (hit.t + hit.seconds - shot[0]).toFixed(2) + "s of blind left.";
}

function sampleTrackNear(rows, t, maxDelta = 0.65) {
  if (!Array.isArray(rows) || !rows.length) return null;
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid][0] < t) lo = mid + 1;
    else hi = mid;
  }
  let best = rows[lo];
  if (lo > 0 && Math.abs(rows[lo - 1][0] - t) < Math.abs(best[0] - t)) {
    best = rows[lo - 1];
  }
  return Math.abs(best[0] - t) <= maxDelta ? best : null;
}

function isAliveAt(round, pid, t) {
  for (const k of round.kills || []) {
    if (k && k.victim === pid && Number.isFinite(k.t) && k.t < t - 0.15) {
      return false;
    }
  }
  return true;
}

function firedRecently(round, pid, t) {
  for (const s of round.shots || []) {
    if (!s || s[1] !== pid) continue;
    if (s[0] >= t - 0.55 && s[0] <= t - 0.04) return true;
  }
  return false;
}

/**
 * Resolve the caster PUUID for a utility placement, including mirror matchups
 * (e.g. Sage vs Sage or KAY/O vs KAY/O) using liveness, proximity, aim vector,
 * and recent firing state.
 */
export function inferCaster(round, u) {
  if (!round || !u) return null;
  if (u.player && round.players?.[u.player]) return u.player;
  if (u.puuid && round.players?.[u.puuid]) return u.puuid;
  const roster = Object.entries(round.players || {});
  const matches = roster.filter(([, p]) => p?.agent === u.agent);
  if (matches.length === 1) return matches[0][0];
  if (matches.length < 2) return null;

  const allowPostDeath = u.agent === "Clove" && u.kind === "smoke";
  const alive = matches.filter(([id]) => allowPostDeath || isAliveAt(round, id, u.t));
  if (alive.length === 1) return alive[0][0];
  const pool = alive.length ? alive : matches;
  if (!Array.isArray(u.at)) return null;

  const probeT = u.kind === "knife" ? Math.max(0, u.t - 0.55)
    : u.kind === "molly" ? Math.max(0, u.t - 0.45)
      : u.t;

  let bestId = null;
  let bestScore = -Infinity;
  let secondScore = -Infinity;
  for (const [id] of pool) {
    const row = sampleTrackNear(round.tracks?.[id], probeT, 0.85);
    if (!row) continue;
    const dx = u.at[0] - row[1];
    const dy = u.at[1] - row[2];
    const distM = Math.hypot(dx, dy) / 100;
    const yawRad = (Number(row[4] || 0) * Math.PI) / 180;
    const facing = distM > 0.25 ? (dx * Math.cos(yawRad) + dy * Math.sin(yawRad)) / (distM * 100) : 0.6;
    const notShooting = firedRecently(round, id, probeT) ? 0 : 1;

    let score = 0;
    if (u.kind === "wall") {
      // Sage/Vyse walls spawn directly in front of the caster (typically 2-12 m away).
      score = -distM * 2.2 + facing * 10 + notShooting * 4;
    } else if (u.kind === "knife" || u.kind === "molly") {
      score = -distM * 0.55 + facing * 8 + notShooting * 6;
    } else {
      // Smokes can be global (Omen/Clove/Brim), so lean on facing + non-shooting + proximity.
      score = -distM * 0.22 + facing * 4.5 + notShooting * 7;
    }
    if (score > bestScore) {
      secondScore = bestScore;
      bestScore = score;
      bestId = id;
    } else if (score > secondScore) {
      secondScore = score;
    }
  }
  // Require a clear margin on global smokes; walls/knives/mollies resolve cleanly with small margin.
  const minMargin = u.kind === "wall" ? 1.5 : u.kind === "smoke" ? 2.5 : 1.8;
  return bestId && (bestScore - secondScore >= minMargin || !Number.isFinite(secondScore)) ? bestId : null;
}

export function abilityEvents(round) {
  const entries = [];
  const roster = Object.entries(round.players);
  const solePlayer = agent => {
    const ids = roster.filter(([, p]) => p.agent === agent);
    return ids.length === 1 ? ids[0][0] : null;
  };
  let ultimate = null;
  for (const a of round.abilities || []) {
    const label = a.agent + " · " + a.ability;
    if (a.phase === "nearsight") {
      const who = round.players[a.target]?.agent || "Unknown player";
      const duration = a.end == null ? "end unknown" : (a.end - a.t).toFixed(2) + "s";
      entries.push({ ...a, focus: a.target, text: who + " nearsighted by " + label + " · " + duration });
      continue;
    }
    const focus = a.player || solePlayer(a.agent);
    if (a.ability === "NULL/cmd" && a.phase === "pulse" && ultimate && focus && ultimate.focus === focus) {
      ultimate.pulses++;
      ultimate.text = label + " · " + ultimate.pulses + " recorded pulse" + (ultimate.pulses === 1 ? "" : "s");
      continue;
    }
    const verb = { launch: "launched", cast: "cast", pulse: "pulse" }[a.phase];
    const entry = { ...a, focus, text: label + " " + verb };
    if (a.ability === "NULL/cmd" && a.phase === "cast") {
      ultimate = entry;
      entry.pulses = 0;
    }
    entries.push(entry);
  }
  // Multiple wall segments can appear in the same frame. Keep their geometry
  // separate, but show one entry per wall placement per caster.
  const walls = new Map();
  for (const u of round.utility || []) {
    if (!zones[u.kind]) continue;
    const focus = inferCaster(round, u);
    if (u.kind === "wall") {
      const wKey = `${u.agent}:${focus || "any"}`;
      if (u.t - walls.get(wKey) < 0.25) continue;
      walls.set(wKey, u.t);
    }
    const ability = zones[u.kind][u.agent] || u.kind;
    const detail = u.kind === "knife" ? scanEstimate(round, u, focus) : "";
    const phase = u.kind === "knife" ? "scan" : "zone";
    const cue = phase === "scan" ? (detail || "Pulse") + " · suppression unknown"
      : { smoke: "Smoke appeared", wall: "Wall appeared", molly: "Hazard appeared" }[u.kind];
    entries.push({ t: u.t, focus, agent: u.agent, ability, phase, cue, text: u.agent + " · " + ability + " · " + cue });
  }
  return entries;
}

export function abilityCue(events, player, t) {
  let recent = "";
  for (const e of events) {
    if (!player || e.focus !== player || t < e.t) continue;
    if (e.phase === "nearsight") {
      if (e.end != null && t < e.end)
        return e.ability + " · Nearsighted · " + (e.end - t).toFixed(1) + "s left";
      if (e.end == null && t - e.t < 1.2) return e.ability + " · Nearsight started · end unknown";
    } else if (e.cue && t - e.t < (e.phase === "scan" ? 3 : 1.6)) {
      recent = e.ability + " · " + e.cue;
    } else if (!e.cue && t - e.t < 1.2) {
      recent = e.ability + " · " + ({ cast: "Cast", launch: "Launched", pulse: "Pulse" })[e.phase];
    }
  }
  return recent;
}

const AGENT_FX_COLORS = {
  jett: 0x7ceeff,
  neon: 0x38bdf8,
  raze: 0xff7a2e,
  omen: 0x8b5cf6,
  yoru: 0x60a5fa,
  chamber: 0xf5c86b,
  reyna: 0xd946ef,
  sage: 0x5eead4,
  vyse: 0xc084fc,
  clove: 0xf472b6,
  brimstone: 0xf97316,
  phoenix: 0xfb923c,
  skye: 0x34d399,
  "kay/o": 0x67e8f9,
  kayo: 0x67e8f9,
  breach: 0xf59e0b,
  viper: 0x4ade80,
  harbor: 0x22d3ee,
  astra: 0xa855f7,
  cypher: 0xe2e8f0,
  waylay: 0xfacc15,
};

export function agentFxColor(agent, fallbackHex = 0x68e8ff) {
  const key = String(agent || "").trim().toLowerCase();
  return AGENT_FX_COLORS[key] ?? fallbackHex;
}

export function classifyFlashAnim(kind) {
  const k = String(kind || "").toLowerCase();
  if (k.includes("skye")) return { kind: "ability_hawk", style: "cast", accent: 0x34d399 };
  if (k.includes("phoenix") && k.includes("left")) return { kind: "ability_orb", style: "curve_left", accent: 0xfb923c };
  if (k.includes("phoenix")) return { kind: "ability_orb", style: "curve_right", accent: 0xfb923c };
  if (k.includes("breach")) return { kind: "ability_cast", style: "snap_cast", accent: 0xf59e0b };
  if (k.includes("vyse") || k.includes("arc_rose")) return { kind: "ability_rose", style: "snap_cast", accent: 0xc084fc };
  if (k.includes("yoru") || k.includes("blindside")) return { kind: "ability_rift", style: "rift_throw", accent: 0x60a5fa };
  if (k.includes("underhand")) return { kind: "ability_flash", style: "underhand", accent: 0x67e8f9 };
  return { kind: "ability_flash", style: "overhand", accent: 0x67e8f9 };
}

export function classifyEventAbilityAnim(ev) {
  const a = String(ev?.ability || "").toLowerCase();
  const ag = String(ev?.agent || "").toLowerCase();
  if (a.includes("zero/point") || a === "knife") return { kind: "ability_blade", style: "blade", accent: 0x818cf8 };
  if (a.includes("frag/ment") || a.includes("hot hands") || a.includes("incendiary") || a.includes("nanoswarm") || a.includes("snake bite") || a.includes("razorvine") || a === "molly") {
    return { kind: "ability_molly", style: "overhand", accent: ag === "viper" ? 0x4ade80 : ag === "vyse" ? 0xc084fc : 0xf97316 };
  }
  if (a.includes("shear") || (a === "wall" && ag === "vyse")) {
    return { kind: "ability_rose", style: "snap_cast", accent: 0xc084fc };
  }
  if (a.includes("barrier") || a === "wall") {
    return { kind: "ability_wall", style: "wall_place", accent: 0x5eead4 };
  }
  if (a.includes("dark cover") || a.includes("ruse") || a.includes("sky smoke") || a.includes("nebula") || a.includes("cloudburst") || a.includes("poison") || a.includes("cove") || a.includes("cyber cage") || a === "smoke") {
    return { kind: "ability_smoke", style: "smoke_cast", accent: agentFxColor(ev?.agent, 0xa78bfa) };
  }
  if (a.includes("guiding light")) return { kind: "ability_hawk", style: "cast", accent: 0x34d399 };
  if (a.includes("trailblazer") || a.includes("regrowth") || a.includes("seekers")) return { kind: "ability_cast", style: "cast", accent: 0x34d399 };
  if (a.includes("blaze") || a.includes("run it back")) return { kind: "ability_cast", style: "cast", accent: 0xfb923c };
  if (a.includes("shrouded") || a.includes("from the shadows") || a.includes("gatecrash") || a.includes("rendezvous")) {
    return { kind: "ability_rift", style: "snap_cast", accent: agentFxColor(ev?.agent, 0x8b5cf6) };
  }
  return { kind: "ability_cast", style: "cast", accent: agentFxColor(ev?.agent, 0x7dd3fc) };
}

/**
 * Pre-index discrete teleport warps and upward launch bursts (Jett Updraft, Raze Satchel)
 * from a round's tracks once on round load so 60 fps playback and scrubbing are deterministic
 * with zero per-frame allocations.
 */
export function indexMovementBursts(tracks, players = {}, unitsPerMetre = 100) {
  const teleports = [];
  const updrafts = [];
  if (!tracks || typeof tracks !== "object") return { teleports, updrafts };
  const invU = 1 / (unitsPerMetre || 100);

  for (const [pid, rows] of Object.entries(tracks)) {
    if (!Array.isArray(rows) || rows.length < 2) continue;
    const info = players[pid] || {};
    const agent = info.agent || info.name || "";
    const team = info.team || null;
    let lastTpT = -Infinity;
    let lastUpT = -Infinity;
    let prevVz = 0;

    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1];
      const b = rows[i];
      const dt = b[0] - a[0];
      if (dt <= 0.008 || dt > 0.45) {
        prevVz = 0;
        continue;
      }
      const dist2d = Math.hypot(b[1] - a[1], b[2] - a[2]) * invU;
      const vzMps = ((b[3] - a[3]) * invU) / dt;

      // Teleport: >= 4.8 m horizontal displacement in <= 0.45 s after round settle (t >= 0.45 s).
      if (b[0] >= 0.45 && dist2d >= 4.8 && b[0] - lastTpT >= 0.35) {
        teleports.push({
          pid,
          t: b[0],
          from: [a[1], a[2], a[3]],
          to: [b[1], b[2], b[3]],
          distM: dist2d,
          agent,
          team,
        });
        lastTpT = b[0];
        prevVz = 0;
        continue;
      }

      // Updraft / Satchel launch impulse: upward vz >= 5.2 m/s rising from below 4.5 m/s.
      if (b[0] >= 0.25 && vzMps >= 5.2 && prevVz < 4.5 && b[0] - lastUpT >= 0.55) {
        updrafts.push({
          pid,
          t: b[0],
          at: [a[1], a[2], a[3]],
          vz: vzMps,
          agent,
          team,
        });
        lastUpT = b[0];
      }
      prevVz = vzMps;
    }
  }
  teleports.sort((a, b) => a.t - b.t);
  updrafts.sort((a, b) => a.t - b.t);
  return { teleports, updrafts };
}

/**
 * Determine if and when a player genuinely resurrected after `deathT` (Sage Res,
 * Clove "Not Dead Yet", Phoenix "Run It Back"), without mistaking post-death
 * ragdoll drift or next-round spawn rows (pitch === 0) for a live player.
 */
export function inferReviveTime(rows, deathT, roundEnd = Infinity) {
  if (!Array.isArray(rows) || rows.length < 2 || !Number.isFinite(deathT)) return null;
  const maxT = Number.isFinite(roundEnd) ? roundEnd - 0.5 : Infinity;
  let startIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i][0] >= deathT + 0.85) {
      startIdx = i;
      break;
    }
  }
  if (startIdx < 0) return null;

  // Dead corpses in VALORANT lock pitch to 0.0; genuine revives resume live aim pitch immediately.
  let consecutiveActivePitch = 0;
  let firstPitchT = null;
  for (let i = startIdx; i < rows.length; i++) {
    const r = rows[i];
    if (r[0] > maxT) break;
    const pitch = Number(r[5] || 0);
    if (Math.abs(pitch) > 0.35) {
      if (consecutiveActivePitch === 0) firstPitchT = r[0];
      consecutiveActivePitch++;
      if (consecutiveActivePitch >= 2) return firstPitchT;
    } else {
      consecutiveActivePitch = 0;
      firstPitchT = null;
    }
  }
  return null;
}

const SPEED_ABILITY_AGENTS = new Set(["neon", "jett", "raze", "reyna", "waylay"]);

/**
 * Detect sustained VALORANT knife-out running (~6.75 m/s, threshold >= 6.10 m/s)
 * while not firing, excluding speed-ability agents whose abilities exceed 6.1 m/s.
 */
export function isKnifeRunSpeed(rows, t, agent, shotAge, unitsPerMetre = 100) {
  if (!Array.isArray(rows) || rows.length < 2) return false;
  if (shotAge < 0.45) return false;
  const ag = String(agent || "").trim().toLowerCase();
  const maxSpd = SPEED_ABILITY_AGENTS.has(ag) ? 6.95 : 7.35;
  const minSpd = SPEED_ABILITY_AGENTS.has(ag) ? 6.45 : 6.10;
  const invU = 1 / (unitsPerMetre || 100);

  const speedAt = (ts) => {
    const r = sampleTrackNear(rows, ts, 0.25);
    if (!r) return 0;
    if (r.length > 7 && r[7] != null) return Number(r[7]) * invU;
    const prev = sampleTrackNear(rows, ts - 0.12, 0.25);
    if (!prev || Math.abs(r[0] - prev[0]) < 0.02) return 0;
    return (Math.hypot(r[1] - prev[1], r[2] - prev[2]) * invU) / Math.abs(r[0] - prev[0]);
  };

  const sNow = speedAt(t);
  if (sNow < minSpd || sNow > maxSpd) return false;
  const sPrev = speedAt(t - 0.20);
  return sPrev >= minSpd && sPrev <= maxSpd;
}
