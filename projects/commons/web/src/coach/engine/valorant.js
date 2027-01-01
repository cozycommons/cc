import { coachFetch, registerBridgeCacheClearer } from "./coachBridge.js";
import { abilityEvents, abilityCue, flashLabel, duringBlind } from "./ability-events.js";
import { createMap } from "./valorant-map.js";

const MAX_CACHED_ROUNDS = 8;
const roundCache = new Map();

registerBridgeCacheClearer((matchId) => {
  if (!matchId) {
    roundCache.clear();
    return;
  }
  const prefix = `${matchId}:`;
  for (const key of roundCache.keys()) {
    if (key.startsWith(prefix)) roundCache.delete(key);
  }
});

function fetchRound(id, n) {
  const key = `${id}:${n}`;
  if (roundCache.has(key)) {
    const cached = roundCache.get(key);
    roundCache.delete(key);
    roundCache.set(key, cached);
    return cached;
  }
  const promise = (async () => {
    const res = await coachFetch(`/api/replays/${encodeURIComponent(id)}/rounds/${n}?world=1`);
    const r = await res.json();
    if (r.error) throw new Error(r.error);
    for (const p of Object.values(r.players)) p.name = p.agent;
    for (const k of r.kills) {
      if (k.ability_kill && !k.weapon && k.weapon_id === "GrenadeAbility" && r.players[k.killer]?.agent === "KAY/O")
        k.weapon = "FRAG/ment";
    }
    r.flashes = r.flashes.map(f => ({ ...f, player: f.puuid, label: flashLabel(f.kind),
      hits: f.hits.map(h => ({ ...h, followup: duringBlind(r, h), player: h.puuid, t: h.t ?? f.pop?.[0] })) }));
    r.events = r.spike.map(s => ({t: s.t, text: "Spike " + (s.kind === "plant" ? "planted" : "defused") + (s.site ? " on " + s.site : "")}));
    r.events.push(...abilityEvents(r));
    return r;
  })().catch((err) => {
    if (roundCache.get(key) === promise) roundCache.delete(key);
    throw err;
  });
  roundCache.set(key, promise);
  if (roundCache.size > MAX_CACHED_ROUNDS) {
    const oldest = roundCache.keys().next().value;
    roundCache.delete(oldest);
  }
  return promise;
}

export const valorant = {
  abilityCue,
  flashLessons: () => import("./flash-lessons.js"),
  createMap, unitsPerMetre: 100, eyeHeight: 0.76, crouchEyeDrop: 0.18, halfHeight: 0.9,
  verticalFov: 70.53, // 103 degrees horizontally at 16:9
  hasTour: qs => !!qs.get("caught") || qs.has("spray") || qs.has("reel"),
  defaultEyes: qs => qs.has("spray") || qs.has("reel"),
  expectMoments: true,
  flatLink: null,
  round(id, n) {
    return fetchRound(id, n);
  },
  prefetchRound(id, n) {
    if (!id || n == null || Number.isNaN(Number(n))) return;
    fetchRound(id, Number(n)).catch(() => {});
  },
  async moments(id, qs) {
    const map = qs.get("caught");
    if (map) {
      const d = await (await coachFetch("/api/caught?map=" + encodeURIComponent(map))).json();
      const title = "Where you got caught on " + map;
      if (!d.spots?.length) return {title, message: "No caught spots on " + map + " yet. They need a replay on a map with local geometry."};
      return {title, moments: d.spots.map(s => ({...s, source: title, link_time: s.t, mate: null, killer: null, victim: null})),
        index: Math.min(Number(qs.get("spot")) || 0, d.spots.length - 1)};
    }
    if (qs.has("spray")) {
      const {worst} = await (await coachFetch("/api/spray")).json();
      const title = "Your spray";
      return worst ? {title, moments: [{...worst, source: title, link_time: worst.t, mate: null, killer: null, victim: null}], index: 0}
        : {title, message: "No spray to show yet. It needs a replay imported with bullet damage."};
    }
    if (qs.has("reel")) {
      const kind = qs.get("reel") || "all";
      const d = await (await coachFetch("/api/reel?" + new URLSearchParams({ kind }))).json();
      const title = d.title || "Learning reel";
      if (!d.moments?.length) return { title, message: "No clips found for this learning reel yet." };
      return { title, moments: d.moments, top: d.moments.length, index: Math.min(Number(qs.get("clip")) || 0, d.moments.length - 1), reel: kind };
    }
    const res = await coachFetch("/api/replays/" + encodeURIComponent(id) + "/moments");
    return res.ok ? res.json() : {moments: []};
  }
};
