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
  // separate, but show one entry for the placement.
  const walls = new Map();
  for (const u of round.utility || []) {
    if (!zones[u.kind]) continue;
    if (u.kind === "wall") {
      if (u.t - walls.get(u.agent) < 0.25) continue;
      walls.set(u.agent, u.t);
    }
    const focus = solePlayer(u.agent);
    const ability = zones[u.kind][u.agent] || u.kind;
    const detail = u.kind === "knife" ? scanEstimate(round, u, focus) : "";
    const phase = u.kind === "knife" ? "scan" : "zone";
    const cue = phase === "scan" ? (detail || "Pulse") + " · suppression unknown"
      : { smoke: "Smoke appeared", wall: "Wall appeared", molly: "Hazard appeared" }[u.kind];
    entries.push({ t: u.t, focus, ability, phase, cue, text: u.agent + " · " + ability + " · " + cue });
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
