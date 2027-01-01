import { utilityWindow } from "./replay-events.js";
import { coachFetch, resolveBridgeAssetUrl } from "./coachBridge.js";
// CS:GO GOTV / VCT-style observer HUD: live 2D tactical minimap radar with
// sound rings, "How could I have known?" / "What timing instead?" intel panel,
// and timeline clue pins.

import { radarUV, radarLevel, rosterSlots, weaponName, placeName } from "./source-replay.js";

const DEFAULT_SOUND_RADIUS_M = 32.5;
const RING_LIFE_S = 0.85;
const FOOTSTEP_MIN_MPS = 3.5;
const FOOTSTEP_STEP_GAP_S = 0.38;
const SHOT_RING_GAP_S = 0.24;

const CLUE_COLORS = {
  footsteps: "#e2e8f0",
  spotted: "#5ad1c9",
  shot: "#ffc65c",
  flash: "#fff3a1",
  plant: "#ff876e", defuse: "#52e2ca", explode: "#fda43c", fire: "#ff942e", he: "#fbd576",
  smoke: "#9fb4d8",
  kill: "#ff5a67",
  death: "#ff5a67",
  fall: "#ff7a59",
};

function fmtClock(t) {
  const s = Math.max(0, Math.round(Number(t) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function createObserverHud({
  radarWrap,
  radarCanvas,
  intelPanel,
  seekPins,
  btnRadar,
  btnIntel,
  onSeek,
  onSwapToEnemy,
  onIntelToggle,
  onInvalidate,
  isReference = false,
}) {
  const ctx = radarCanvas ? radarCanvas.getContext("2d") : null;
  let round = null;
  let minimap = null, source = false;
  let cards = [];
  let rosterActive = false;
  let timelineEvents = [];
  function buildRoster() {
    const bar = document.getElementById("gotv");
    const slots = round ? rosterSlots(round, _myTeam) : [];
    rosterActive = !isReference && (source || (!!round?.states && slots.length > 0));
    bar.hidden = !rosterActive;
    if (!rosterActive) {
      cards = [];
      return;
    }
    for (const side of ["CT", "T"]) document.getElementById("team-" + side).replaceChildren();
    cards = slots.map(({ id, team, slotSide, key }) => {
      const button = document.createElement("button");
      button.className = "player-card";
      button.innerHTML = "<kbd></kbd><strong></strong><span></span><small></small><i></i>";
      const [slot, name, weapon, gear, hp] = button.children;
      slot.textContent = key;
      const pInfo = round.players[id];
      name.textContent = pInfo.me ? `${pInfo.name} ★` : pInfo.name;
      button.onclick = () => onSwapToEnemy(id);
      document.getElementById("team-" + (slotSide || team)).append(button);
      return { button, id, weapon, gear, hp, key, team, slotSide: slotSide || team };
    });
  }

  function updateRoster(t, { vp, players, bomb }) {
    const alive = { CT: 0, T: 0 };
    for (const card of cards) {
      const { id, slotSide, button, weapon, gear, hp } = card;
      const player = players.find(p => p.id === id);
      if (!player) continue;
      const { dead, state: s } = player;
      if (!dead) alive[slotSide]++;
      const selected = id === vp;
      const wLabel = dead ? "Out" : s?.defusing ? "Defusing" : (source ? weaponName(s?.weapon) : s?.weapon) || "—";
      const rawHp = dead ? 0 : (s?.hp ?? 100);
      const unknownHp = !dead && rawHp < 0;
      const hpVal = unknownHp ? -1 : Math.max(0, Math.min(100, rawHp));
      if (card.state === s?.time && card.dead === dead && card.selected === selected && card.wLabel === wLabel && card.hpVal === hpVal) continue;
      card.state = s?.time;
      card.dead = dead;
      card.selected = selected;
      card.wLabel = wLabel;
      card.hpVal = hpVal;
      button.classList.toggle("dead", dead);
      button.setAttribute("aria-pressed", String(selected));
      weapon.textContent = wLabel;
      gear.textContent = dead
        ? ""
        : s
          ? [unknownHp ? "? HP" : hpVal + " HP", s.armor && "◆" + s.armor, s.helmet && "H", s.defuser && "Kit"].filter(Boolean).join(" ")
          : "";
      hp.style.transform = "scaleX(" + (dead ? 0 : unknownHp ? 1 : hpVal / 100) + ")";
      button.title = [round.players[id].name, source ? placeName(s?.place) : "", wLabel, gear.textContent.replace("◆", "Armor ").replace(/ H\b/, " Helmet")].filter(Boolean).join(" · ");
    }
    const info = round.roundInfo || {};
    const done = t >= (info.endTime ?? round.end);
    const score = (done ? info.scoreAfter : null) || info.scoreBefore;
    const reason = { bomb_defused: "Bomb defused", bomb_exploded: "Bomb exploded", ct_elimination: "Elimination",
      t_elimination: "Elimination", time_expired: "Time expired" }[info.reason] || info.reason?.replaceAll("_", " ");
    const winner = info.winner || round.winner;
    const set = (id, text) => {
      const el = document.getElementById(id);
      if (el.textContent !== text) el.textContent = text;
    };
    const leftLbl = source ? "CT" : (info.leftLabel || "ALLY");
    const rightLbl = source ? "T" : (info.rightLabel || "ENEMY");
    set(
      "gotv-score",
      score ? `${leftLbl}  ${score[0] ?? "–"} : ${score[1] ?? "–"}  ${rightLbl}` : `Round ${Number(round.round ?? 0) + 1}`,
    );
    set("gotv-alive", alive.CT + " vs " + alive.T + " alive");
    set("gotv-result", done && winner ? [winner + " win", reason].filter(Boolean).join(" · ") : "");
    let bombLabel = bomb?.label || "";
    let bombAction = bomb?.action || "";
    if (!source && Array.isArray(round.spike) && round.spike.length) {
      let spState = null;
      for (const sp of round.spike) {
        if (sp && sp.t <= t) spState = sp;
      }
      if (spState?.kind === "plant") {
        bombLabel = spState.site ? `Spike · ${spState.site}` : "Spike planted";
        bombAction = "plant";
      } else if (spState?.kind === "defuse") {
        bombLabel = "Spike defused";
        bombAction = "defuse";
      }
    }
    set("gotv-bomb", bombLabel);
    const pill = document.getElementById("gotv-bomb");
    if (pill.dataset.action !== bombAction) pill.dataset.action = bombAction;
  }
  let unitsPerMetre = 100;
  let _myTeam = null;
  let meP = null;

  let radarEnabled = !isReference && window.innerWidth >= 840;
  let intelOpen = false;

  // Cached minimap images keyed by URL so multi-floor radar switches never blink.
  const imgCache = new Map();
  let imgUrl = null;
  let imgEl = null;
  let imgReady = false;

  // Pre-indexed sound events for the current round: [{ t, x, y, kind, puuid }]
  let soundEvents = [];
  let soundRadiusM = DEFAULT_SOUND_RADIUS_M;

  // Intel fights state
  let fights = [];
  let activeFightIdx = -1;
  let manualFightIdx = -1;
  let renderedFightKey = "";

  // Dirty-checking for radar redraws
  let lastRadarKey = "", lastRadarTime = -Infinity, lastRadarPlayer, wasPlaying, radarUtility;
  let radarSize = 200;

  function cacheMinimapImage(url) {
    if (!url || imgCache.has(url)) return imgCache.get(url) || null;
    const entry = { img: new Image(), ready: false };
    // Never set crossOrigin="anonymous": media.valorant-api.com omits Vary: Origin and
    // Access-Control-Allow-Origin on non-CORS <img> fetches, so Chrome's disk cache fails CORS
    // image loads. Radar only calls drawImage() and never reads canvas pixels.
    entry.img.referrerPolicy = "no-referrer";
    entry.img.onload = () => {
      entry.ready = true;
      if (imgUrl === url) {
        imgEl = entry.img;
        imgReady = true;
        lastRadarKey = "";
        onInvalidate?.();
      }
    };
    entry.img.onerror = () => {
      entry.ready = false;
      if (imgUrl === url) {
        imgReady = false;
        lastRadarKey = "";
      }
    };
    entry.img.src = resolveBridgeAssetUrl(url);
    imgCache.set(url, entry);
    return entry;
  }

  function loadMinimapImage(url) {
    if (!url) {
      imgUrl = null;
      imgEl = null;
      imgReady = false;
      return;
    }
    const entry = cacheMinimapImage(url);
    imgUrl = url;
    imgEl = entry?.img || null;
    imgReady = !!entry?.ready;
  }

  function preloadMinimapLevels(mm) {
    if (mm?.image) cacheMinimapImage(mm.image);
    for (const lv of mm?.levels || []) {
      if (lv?.image) cacheMinimapImage(lv.image);
    }
  }

  function hasRadarData() {
    return !!minimap?.levels?.length || !!(
      minimap &&
      typeof minimap.xm === "number" &&
      typeof minimap.ym === "number" &&
      typeof minimap.xa === "number" &&
      typeof minimap.ya === "number"
    );
  }

  function hasIntelData() {
    return fights.length > 0;
  }

  function syncButtons() {
    const canRadar = !isReference && hasRadarData();
    if (btnRadar) {
      btnRadar.hidden = !canRadar;
      btnRadar.setAttribute("aria-pressed", String(canRadar && radarEnabled));
    }
    if (radarWrap) {
      radarWrap.hidden = !(canRadar && radarEnabled);
    }

    const canIntel = !isReference && hasIntelData();
    if (btnIntel) {
      btnIntel.hidden = !canIntel;
      btnIntel.setAttribute("aria-pressed", String(canIntel && intelOpen));
    }
    if (intelPanel) {
      intelPanel.hidden = !(canIntel && intelOpen);
    }
  }

  function buildSoundEvents(R, upm) {
    const out = [];
    const lastStepByPlayer = new Map();

    // 1. Footsteps from R.intel.steps if available, else derive from track speed > 3.5 m/s.
    const intelSteps = R.intel?.steps;
    if (Array.isArray(intelSteps) && intelSteps.length) {
      for (let i = 0; i < intelSteps.length; i++) {
        const s = intelSteps[i];
        if (!Array.isArray(s) || s.length < 4) continue;
        const t = s[0], p = s[1], x = s[2], y = s[3];
        const prevT = lastStepByPlayer.get(p) ?? -99;
        if (t - prevT >= FOOTSTEP_STEP_GAP_S) {
          out.push({ t, puuid: p, x, y, kind: "step" });
          lastStepByPlayer.set(p, t);
        }
      }
    } else if (R.tracks) {
      for (const [p, rows] of Object.entries(R.tracks)) {
        if (!rows || rows.length < 2) continue;
        let prevRingT = -99;
        for (let i = 1; i < rows.length; i++) {
          const a = rows[i - 1], b = rows[i];
          const dt = b[0] - a[0];
          if (dt <= 0.01 || dt > 0.5) continue;
          const mps = Math.hypot(b[1] - a[1], b[2] - a[2]) / (dt * upm);
          if (mps > FOOTSTEP_MIN_MPS && b[0] - prevRingT >= FOOTSTEP_STEP_GAP_S) {
            out.push({ t: b[0], puuid: p, x: b[1], y: b[2], kind: "step" });
            prevRingT = b[0];
          }
        }
      }
    }

    // 2. Gunshots from R.shots (throttled per shooter so full sprays pulse cleanly).
    const lastShotByPlayer = new Map();
    const shots = R.shots || [];
    for (let i = 0; i < shots.length; i++) {
      const sh = shots[i];
      const t = sh[0], p = sh[1], x = sh[2], y = sh[3];
      const prevT = lastShotByPlayer.get(p) ?? -99;
      if (t - prevT >= SHOT_RING_GAP_S) {
        out.push({ t, puuid: p, x, y, kind: "shot" });
        lastShotByPlayer.set(p, t);
      }
    }

    out.sort((a, b) => a.t - b.t);
    return out;
  }

  function renderTimelinePins() {
    if (!seekPins) return;
    seekPins.textContent = "";
    if (isReference || !round) return;
    const span = Math.max(0.1, (round.end ?? 100) - (round.start ?? 0));
    const start = round.start ?? 0;

    const pins = [];
    const seen = new Set();
    const addPin = (t, kind, title) => {
      if (typeof t !== "number" || !Number.isFinite(t)) return;
      const pct = ((t - start) / span) * 100;
      if (pct < 0 || pct > 100) return;
      const key = `${kind}:${Math.round(t * 2)}`;
      if (!source && seen.has(key)) return;
      seen.add(key);
      pins.push({ t, pct, kind, title });
    };

    for (const f of fights) {
      if (Array.isArray(f.clues)) {
        for (const c of f.clues) {
          addPin(c.t, c.kind || "footsteps", `${fmtClock(c.t)} · ${c.label || c.text || c.kind}`);
        }
      }
      const fKind = f.kind === "fall" ? "fall" : "kill";
      addPin(f.t, fKind, `${fmtClock(f.t)} · ${f.enemy_agent || f.kind || "Fight"}`);
    }

    if (source) {
      for (const k of round.kills) {
        addPin(k.t, "kill", fmtClock(k.t) + " · " + (round.players[k.killer]?.name || "World") + " › " + round.players[k.victim]?.name);
      }
      for (const b of round.bomb || []) {
        if (["plant", "defuse", "explode"].includes(b.action)) addPin(b.t, b.action, fmtClock(b.t) + " · " + b.action);
      }
      for (const g of round.grenades || []) addPin(g.t, g.kind, fmtClock(g.t) + " · " + g.kind);
    } else if (!pins.length && Array.isArray(round.kills)) {
      for (const k of round.kills) {
        if (k.victim === meP || k.killer === meP) {
          addPin(k.t, "kill", `${fmtClock(k.t)} · ${(source ? weaponName(k.weapon) : k.weapon) || "Kill"}`);
        }
      }
    }

    pins.sort((a, b) => a.t - b.t);
    timelineEvents = pins.map((p) => ({ t: p.t, kind: p.kind, title: p.title }));

    // Cluster visually overlapping pins (< 1.1% apart) while preserving all events for Prev/Next navigation
    const PRIORITY = { death: 6, fall: 6, kill: 5, explode: 5, plant: 4, defuse: 4, flash: 3, fire: 2, he: 2, smoke: 2, shot: 2, spotted: 1, footsteps: 1 };
    const clusters = [];
    for (const pin of pins) {
      const prev = clusters[clusters.length - 1];
      if (prev && Math.abs(pin.pct - prev.pct) < 1.1) {
        prev.count += 1;
        prev.titles.push(pin.title);
        if ((PRIORITY[pin.kind] || 0) > (PRIORITY[prev.kind] || 0)) {
          prev.kind = pin.kind;
          prev.t = pin.t;
        }
      } else {
        clusters.push({ ...pin, count: 1, titles: [pin.title] });
      }
    }

    const frag = document.createDocumentFragment();
    for (const pin of clusters) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "seek-pin pin-" + pin.kind + (pin.count > 1 ? " pin-cluster" : "");
      btn.style.left = pin.pct.toFixed(2) + "%";
      btn.style.background = CLUE_COLORS[pin.kind] || "#e2e8f0";
      const label = pin.count > 1 ? `${pin.titles[0]} (+${pin.count - 1} more)` : pin.title;
      btn.title = label;
      btn.setAttribute("aria-label", label);
      btn.onclick = (e) => {
        e.stopPropagation();
        onSeek?.(pin.t);
      };
      frag.appendChild(btn);
    }
    seekPins.appendChild(frag);
  }

  function pickFightIndex(t, moment) {
    if (!fights.length) return -1;
    if (manualFightIdx >= 0 && manualFightIdx < fights.length) return manualFightIdx;

    if (moment) {
      let best = -1;
      let bestScore = Infinity;
      for (let i = 0; i < fights.length; i++) {
        const f = fights[i];
        const dt = Math.abs(f.t - moment.t);
        const sameEnemy = moment.enemy && f.enemy === moment.enemy ? -3 : 0;
        const score = dt + sameEnemy;
        if (score < bestScore) {
          bestScore = score;
          best = i;
        }
      }
      if (best >= 0) return best;
    }

    // Full-round: prefer fight whose lead-in window covers T, else nearest fight.
    let windowBest = -1;
    let windowDist = Infinity;
    let nearest = 0;
    let nearestDist = Infinity;
    for (let i = 0; i < fights.length; i++) {
      const f = fights[i];
      const dt = Math.abs(f.t - t);
      if (dt < nearestDist) {
        nearestDist = dt;
        nearest = i;
      }
      if (t >= f.t - 15 && t <= f.t + 5 && dt < windowDist) {
        windowDist = dt;
        windowBest = i;
      }
    }
    return windowBest >= 0 ? windowBest : nearest;
  }

  function renderIntelPanel(idx) {
    if (!intelPanel) return;
    if (idx < 0 || idx >= fights.length) {
      intelPanel.innerHTML = "";
      renderedFightKey = "";
      return;
    }
    const key = `${idx}/${fights.length}`;
    if (key === renderedFightKey) return;
    renderedFightKey = key;

    const f = fights[idx];
    const enemyName = f.enemy_agent || (f.enemy && round?.players?.[f.enemy]?.name) || "Enemy";
    const kindTag = f.kind === "fall" ? "Fall" : f.kind === "kill" ? "Kill" : "Death";
    const meta = [kindTag, f.kind === "fall" ? null : enemyName, source ? weaponName(f.weapon) : f.weapon, fmtClock(f.t)].filter(Boolean).join(" · ");

    const clues = Array.isArray(f.clues) ? f.clues : [];
    const cluesHtml = clues.length
      ? clues
          .map((c, ci) => {
            const color = CLUE_COLORS[c.kind] || "#e2e8f0";
            const dist = c.m != null ? ` (${Math.round(c.m)} m)` : "";
            const label = c.label || c.text || c.kind || "Clue";
            const desc = c.text && c.text !== c.label ? `<span class="intel-clue-sub">${escapeHtml(c.text)}</span>` : "";
            return `<button type="button" class="intel-jump" data-t="${Number(c.t)}" data-ci="${ci}">` +
              `<i class="intel-dot" style="background:${color}"></i>` +
              `<span class="intel-time">${escapeHtml(fmtClock(c.t))}</span>` +
              `<span class="intel-clue-txt">${escapeHtml(label)}${escapeHtml(dist)}${desc}</span>` +
              `</button>`;
          })
          .join("")
      : `<div class="intel-empty">No prior audio or minimap clues recorded before this fight.</div>`;

    let sawHtml = "";
    if (f.enemy_saw && f.enemy_saw.text) {
      const jumpT = f.enemy_saw.enemy_t ?? f.enemy_saw.you_t;
      const sawBtn = jumpT != null
        ? `<button type="button" class="intel-mini-btn" data-t="${Number(jumpT)}" data-swap="${escapeHtml(f.enemy || "")}">Watch ${escapeHtml(fmtClock(jumpT))}</button>`
        : "";
      sawHtml =
        `<div class="intel-sec">` +
        `<div class="intel-sec-head"><span>What ${escapeHtml(enemyName)} saw</span>${sawBtn}</div>` +
        `<p class="intel-copy">${escapeHtml(f.enemy_saw.text)}</p>` +
        `</div>`;
    }

    let timingHtml = "";
    if (f.timing) {
      const parts = [];
      if (f.timing.vulnerable?.text) parts.push(f.timing.vulnerable.text);
      if (f.timing.teammate_sync?.text) parts.push(f.timing.teammate_sync.text);
      if (f.timing.summary && !parts.includes(f.timing.summary)) parts.push(f.timing.summary);
      const altT = f.timing.teammate_sync?.better_t ?? f.timing.vulnerable?.t_start ?? null;
      const altBtn = altT != null
        ? `<button type="button" class="intel-mini-btn" data-t="${Number(altT)}">Jump to ${escapeHtml(fmtClock(altT))}</button>`
        : "";
      if (parts.length || altBtn) {
        timingHtml =
          `<div class="intel-sec">` +
          `<div class="intel-sec-head"><span>What timing instead?</span>${altBtn}</div>` +
          parts.map((p) => `<p class="intel-copy">${escapeHtml(p)}</p>`).join("") +
          `</div>`;
      }
    }

    const pagerHtml = fights.length > 1
      ? `<span class="intel-pager">` +
        `<button type="button" class="intel-step" data-dir="-1" aria-label="Previous fight" ${idx === 0 ? "disabled" : ""}>‹</button>` +
        `<span>${idx + 1}/${fights.length}</span>` +
        `<button type="button" class="intel-step" data-dir="1" aria-label="Next fight" ${idx === fights.length - 1 ? "disabled" : ""}>›</button>` +
        `</span>`
      : "";

    intelPanel.innerHTML =
      `<div class="intel-head">` +
      `<div class="intel-title-wrap"><strong class="intel-title">How could I have known?</strong><span class="intel-meta">${escapeHtml(meta)}</span></div>` +
      `<div class="intel-head-actions">${pagerHtml}<button type="button" class="intel-close" aria-label="Close intel">✕</button></div>` +
      `</div>` +
      `<div class="intel-body">` +
      `<div class="intel-clues">${cluesHtml}</div>` +
      sawHtml +
      timingHtml +
      `</div>`;

    for (const btn of intelPanel.querySelectorAll("[data-t]")) {
      btn.onclick = () => {
        const targetT = Number(btn.dataset.t);
        if (Number.isFinite(targetT)) onSeek?.(targetT);
        if (btn.dataset.swap) onSwapToEnemy?.(btn.dataset.swap);
      };
    }
    for (const btn of intelPanel.querySelectorAll(".intel-step")) {
      btn.onclick = () => {
        const dir = Number(btn.dataset.dir);
        manualFightIdx = Math.max(0, Math.min(fights.length - 1, idx + dir));
        activeFightIdx = manualFightIdx;
        renderIntelPanel(activeFightIdx);
        onSeek?.(fights[activeFightIdx].t);
      };
    }
    const closeBtn = intelPanel.querySelector(".intel-close");
    if (closeBtn) {
      closeBtn.onclick = () => {
        intelOpen = false;
        syncButtons();
        onIntelToggle?.(false);
      };
    }
  }

  function toPx(x, y, size) {
    if (minimap.levels) return radarUV(minimap, x, y).map(n => n * size);
    const u = y * minimap.xm + minimap.xa;
    const v = x * minimap.ym + minimap.ya;
    return [u * size, v * size];
  }

  function drawRadar(t, state) {
    if (!ctx || !radarWrap || radarWrap.hidden || !hasRadarData() || !round) return;

    const vp = state.vp || "";
    const now = state.now ?? performance.now();
    if (source && lastRadarKey && state.playing && wasPlaying && vp === lastRadarPlayer
      && now - lastRadarTime < 33) return;
    const targetSize = Math.min(window.innerWidth < 840 ? 156 : 204, Math.max(80, Math.floor(window.innerHeight * 0.3)));
    if (targetSize !== radarSize) {
      radarSize = targetSize;
      lastRadarKey = "";
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pxW = Math.round(radarSize * dpr);
    if (radarCanvas.width !== pxW || radarCanvas.height !== pxW) {
      radarCanvas.width = pxW;
      radarCanvas.height = pxW;
      radarCanvas.style.width = radarSize + "px";
      radarCanvas.style.height = radarSize + "px";
      lastRadarKey = "";
    }

    const enemy = state.activeEnemy || "";
    if (minimap.levels) {
      const feet = state.players.find(p => p.id === vp)?.feet;
      const level = radarLevel(minimap.levels, feet);
      loadMinimapImage(level.image);
      const label = { default: "Main", lower: "Lower", upper: "Upper", top: "Top" }[level.name];
      if (minimap.levels.length === 1 || !label) delete radarWrap.dataset.level;
      else if (radarWrap.dataset.level !== label) radarWrap.dataset.level = label;
    }
    const radarKey = `${source ? t : t.toFixed(2)}|${vp}|${enemy}|${imgUrl || ""}|${imgReady ? 1 : 0}|${radarSize}`;
    if (radarKey === lastRadarKey && wasPlaying === state.playing) return;
    lastRadarKey = radarKey;
    lastRadarPlayer = vp;
    lastRadarTime = now;
    wasPlaying = state.playing;

    const S = radarSize;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, S, S);

    // Subtle dark backdrop
    ctx.fillStyle = "rgba(10, 14, 20, 0.88)";
    ctx.fillRect(0, 0, S, S);

    if (imgReady && imgEl) {
      ctx.save();
      ctx.globalAlpha = 0.88;
      ctx.drawImage(imgEl, 0, 0, S, S);
      ctx.restore();
    }

    // 1. Expanding sound rings (32.5 m scaled by |xm|)
    const ringMaxPx = (soundRadiusM * unitsPerMetre) * Math.abs(minimap.xm) * S;
    if (soundEvents.length && ringMaxPx > 2) {
      // Binary search first event with ev.t >= t - RING_LIFE_S
      const minT = t - RING_LIFE_S;
      let lo = 0, hi = soundEvents.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (soundEvents[mid].t < minT) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < soundEvents.length; i++) {
        const ev = soundEvents[i];
        if (ev.t > t) break;
        const age = t - ev.t;
        if (age < 0 || age > RING_LIFE_S) continue;
        const frac = age / RING_LIFE_S;
        const r = ringMaxPx * (0.12 + 0.88 * frac);
        const alpha = (1 - frac) * (ev.kind === "shot" ? 0.65 : 0.48);
        const [px, py] = toPx(ev.x, ev.y, S);
        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.strokeStyle = ev.kind === "shot"
          ? `rgba(255, 198, 92, ${alpha.toFixed(3)})`
          : `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
        ctx.lineWidth = ev.kind === "shot" ? 1.5 : 1.1;
        ctx.stroke();
      }
    }

    // 1.5. Active tactical utility (smokes, walls, mollies, knife scan) on radar
    const utilList = radarUtility(t);
    if (utilList.length) {
      const pxPerUnit = Math.abs(minimap.xm) * S;
      for (let i = 0; i < utilList.length; i++) {
        const u = utilList[i].row;
        const [ux, uy] = toPx(u.at[0], u.at[1], S);
        const rem = Math.max(0, u.end - t);
        const fade = rem < 1.0 ? Math.max(0.2, rem) : 1.0;
        const rPx = Math.max(4, (u.radius || (source ? (u.kind === "smoke" ? 3.6 : 3) : 4.2 * unitsPerMetre)) * pxPerUnit);
        if (u.kind === "smoke") {
          ctx.beginPath();
          ctx.arc(ux, uy, rPx, 0, Math.PI * 2);
          const isPurp = u.agent === "Clove" || u.agent === "Omen" || u.agent === "Astra";
          const isGreen = u.agent === "Viper";
          ctx.fillStyle = isPurp
            ? `rgba(148, 122, 210, ${(0.34 * fade).toFixed(3)})`
            : isGreen
              ? `rgba(74, 198, 134, ${(0.34 * fade).toFixed(3)})`
              : `rgba(164, 184, 210, ${(0.36 * fade).toFixed(3)})`;
          ctx.fill();
          ctx.strokeStyle = `rgba(220, 232, 248, ${(0.72 * fade).toFixed(3)})`;
          ctx.lineWidth = 1.2;
          ctx.stroke();
        } else if (u.kind === "wall") {
          const wYaw = ((u.yaw || 0) * Math.PI) / 180;
          const ang = Math.atan2(Math.cos(wYaw) * minimap.ym, Math.sin(wYaw) * minimap.xm) + Math.PI / 2;
          const half = Math.max(3, ((u.radius || 2 * unitsPerMetre) * 0.5) * pxPerUnit);
          ctx.beginPath();
          ctx.moveTo(ux - Math.cos(ang) * half, uy - Math.sin(ang) * half);
          ctx.lineTo(ux + Math.cos(ang) * half, uy + Math.sin(ang) * half);
          ctx.strokeStyle = u.agent === "Vyse" ? "rgba(205, 165, 255, 0.9)" : "rgba(120, 230, 245, 0.92)";
          ctx.lineWidth = 3.2;
          ctx.stroke();
        } else if (u.kind === "molly" || u.kind === "fire") {
          ctx.beginPath();
          ctx.arc(ux, uy, rPx, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(255, 145, 58, ${(0.28 * fade).toFixed(3)})`;
          ctx.fill();
          ctx.strokeStyle = `rgba(255, 185, 92, ${(0.8 * fade).toFixed(3)})`;
          ctx.lineWidth = 1.1;
          ctx.stroke();
        } else if (u.kind === "knife") {
          const frac = Math.min(1, Math.max(0.08, (t - u.t) / Math.max(0.4, u.end - u.t)));
          ctx.beginPath();
          ctx.arc(ux, uy, rPx * frac, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(130, 185, 255, ${(0.75 * (1 - frac * 0.7)).toFixed(3)})`;
          ctx.lineWidth = 1.3;
          ctx.stroke();
        }
      }
    }

    // 2. Spike plant marker (if planted and not yet defused)
    const spikes = round.spike || [];
    let planted = ["plant", "begin_defuse"].includes(state.bomb?.action) ? state.bomb : null;
    let defused = false;
    for (let i = 0; i < spikes.length; i++) {
      const sp = spikes[i];
      if (sp.t <= t) {
        if (sp.kind === "plant") planted = sp;
        else if (sp.kind === "defuse") defused = true;
      }
    }
    if (planted && !defused && Array.isArray(planted.at)) {
      const [sx, sy] = toPx(planted.at[0], planted.at[1], S);
      const pulse = 0.5 + 0.5 * Math.sin(t * 7);
      ctx.beginPath();
      ctx.arc(sx, sy, 5 + pulse * 3, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(255, 92, 92, ${(0.45 + 0.45 * pulse).toFixed(2)})`;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.fillStyle = "#ffca45";
      ctx.strokeStyle = "#1a1105";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(sx, sy - 5);
      ctx.lineTo(sx + 4.5, sy + 3.5);
      ctx.lineTo(sx - 4.5, sy + 3.5);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    // 3. Dead players as muted ×
    const players = state.players || [];
    for (let i = 0; i < players.length; i++) {
      const pl = players[i];
      if (!pl.dead || !pl.pos || !Number.isFinite(pl.pos[0]) || !Number.isFinite(pl.pos[1])) continue;
      const [px, py] = toPx(pl.pos[0], pl.pos[1], S);
      ctx.strokeStyle = source ? (pl.ours ? "#5ea8ff80" : "#f5b04180") : pl.ours ? "rgba(135, 195, 255, 0.48)" : "rgba(255, 140, 148, 0.48)";
      ctx.lineWidth = 1.6;
      const r = 3.2;
      ctx.beginPath();
      ctx.moveTo(px - r, py - r);
      ctx.lineTo(px + r, py + r);
      ctx.moveTo(px + r, py - r);
      ctx.lineTo(px - r, py + r);
      ctx.stroke();
    }

    // 4. Living players: FOV vision cones + crisp team-colored arrows
    const coneHalfRad = (44 * Math.PI) / 180;
    for (let i = 0; i < players.length; i++) {
      const pl = players[i];
      if (pl.dead || !pl.pos || !Number.isFinite(pl.pos[0]) || !Number.isFinite(pl.pos[1])) continue;
      const [px, py] = toPx(pl.pos[0], pl.pos[1], S);
      const yawRad = (pl.yaw * Math.PI) / 180;
      const angle = minimap.levels ? yawRad : Math.atan2(Math.cos(yawRad) * minimap.ym, Math.sin(yawRad) * minimap.xm);

      const isViewed = pl.id === vp;
      const isEnemyHighlight = pl.id === enemy;
      const coneLen = isViewed || isEnemyHighlight ? 28 : 20;
      const fillBase = source ? (pl.ours ? "94, 168, 255" : "245, 176, 65") : pl.me
        ? "40, 230, 197"
        : pl.ours
          ? "74, 163, 255"
          : "255, 90, 103";

      // Translucent FOV vision cone
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.arc(px, py, coneLen, angle - coneHalfRad, angle + coneHalfRad);
      ctx.closePath();
      ctx.fillStyle = `rgba(${fillBase}, ${isViewed || isEnemyHighlight ? 0.28 : 0.14})`;
      ctx.fill();

      // Highlight ring for viewed player or active enemy/killer
      if (isViewed || isEnemyHighlight) {
        ctx.beginPath();
        ctx.arc(px, py, 8, 0, Math.PI * 2);
        ctx.strokeStyle = isViewed ? "#ffffff" : source ? (pl.ours ? "#5ea8ff" : "#f5b041") : "#ffd166";
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }

      // Crisp directional arrow
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(angle);
      ctx.beginPath();
      ctx.moveTo(6.2, 0);
      ctx.lineTo(-4.2, 4.1);
      ctx.lineTo(-2.2, 0);
      ctx.lineTo(-4.2, -4.1);
      ctx.closePath();
      ctx.fillStyle = `rgb(${fillBase})`;
      ctx.fill();
      ctx.strokeStyle = isViewed ? "#ffffff" : "#0b0e14";
      ctx.lineWidth = isViewed ? 1.3 : 1.0;
      ctx.stroke();
      ctx.restore();
    }
  }

  function setRound(R, opts = {}) {
    round = R;
    radarUtility = utilityWindow(R?.grenades?.length ? R.grenades : R?.utility, true);
    source = !!opts.source && !!R.id && !isReference;
    unitsPerMetre = opts.unitsPerMetre || 100;
    _myTeam = opts.myTeam ?? null;
    meP = opts.meP ?? null;
    buildRoster();
    if (source && opts.csgo) {
      coachFetch("/api/csgo-radar/" + encodeURIComponent(R.map)).then(r => r.ok ? r.json() : null).then(data => {
        if (round !== R || !data?.levels?.length) return;
        minimap = { ...data, xm: 1 / (0.0254 * data.scale * data.size) };
        preloadMinimapLevels(minimap);
        lastRadarKey = "";
        syncButtons();
        onInvalidate?.();
      }).catch(() => {}); // A local map export can omit its radar.
    }
    minimap = R?.minimap || opts.fallbackMinimap || null;
    soundRadiusM = R?.intel?.sound_radius_m || DEFAULT_SOUND_RADIUS_M;
    soundEvents = R ? buildSoundEvents(R, unitsPerMetre) : [];

    fights = Array.isArray(R?.intel?.fights) ? R.intel.fights : [];
    activeFightIdx = -1;
    manualFightIdx = -1;
    renderedFightKey = "";
    lastRadarKey = "";

    preloadMinimapLevels(minimap);
    loadMinimapImage(minimap?.image || null);

    if (fights.length && !isReference) {
      activeFightIdx = 0;
      renderIntelPanel(0);
    } else {
      intelOpen = false;
    }

    renderTimelinePins();
    syncButtons();
  }

  function setFallbackMinimap(mm) {
    if (!round?.minimap && mm && mm !== minimap) {
      minimap = mm;
      preloadMinimapLevels(minimap);
      loadMinimapImage(minimap?.image || null);
      lastRadarKey = "";
      syncButtons();
    }
  }

  function update(t, state) {
    if (isReference || !round) return;
    if (fights.length) {
      const nextIdx = pickFightIndex(t, state.moment);
      if (nextIdx !== activeFightIdx) {
        activeFightIdx = nextIdx;
        renderIntelPanel(activeFightIdx);
      }
    }
    if (rosterActive) updateRoster(t, state);
    drawRadar(t, state);
  }

  function toggleRadar(force) {
    if (isReference) return false;
    if (force === false) {
      radarEnabled = false;
      lastRadarKey = "";
      syncButtons();
      return false;
    }
    if (!hasRadarData()) return false;
    radarEnabled = force !== undefined ? !!force : !radarEnabled;
    lastRadarKey = "";
    syncButtons();
    return radarEnabled;
  }

  function toggleIntel(force) {
    if (isReference || !hasIntelData()) return false;
    intelOpen = force !== undefined ? !!force : !intelOpen;
    syncButtons();
    if (intelOpen && activeFightIdx >= 0) renderIntelPanel(activeFightIdx);
    onIntelToggle?.(intelOpen);
    return intelOpen;
  }

  function resetManualFight() {
    manualFightIdx = -1;
    renderedFightKey = "";
  }

  function activeFight() {
    return activeFightIdx >= 0 && activeFightIdx < fights.length ? fights[activeFightIdx] : null;
  }

  if (btnRadar) btnRadar.onclick = () => toggleRadar();
  if (btnIntel) btnIntel.onclick = () => toggleIntel();
  syncButtons();

  return {
    setRound,
    setFallbackMinimap,
    selectSlot(key) {
      const card = cards.find(c => c.key === key);
      if (card) card.button.click();
      return !!card;
    },
    update,
    toggleRadar,
    toggleIntel,
    resetManualFight,
    activeFight,
    get radarOn() { return !isReference && hasRadarData() && radarEnabled; },
    get intelOn() { return !isReference && hasIntelData() && intelOpen; },
    get hasIntel() { return !isReference && hasIntelData(); },
    get timelineEvents() { return timelineEvents; },
    get hasRoster() { return rosterActive; },
    invalidate() { lastRadarKey = ""; },
  };
}
