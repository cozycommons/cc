import { cueEvents } from "./flash-view.js";
// Lightweight directional stereo Web Audio soundscape for /watch3d.
// Synthesizes crisp, non-intrusive tactical audio cues (panned footsteps, shots,
// headshot dinks, flash pops, and elimination cues) with zero external audio assets.

const SOUND_RADIUS_M = 32.5;
const SHOT_RADIUS_M = 55.0;

export function createReplayAudio({ btnToggle, isReference = false }) {
  let enabled = !isReference;
  let ctx = null;
  let noiseBuf = null;
  let audioBroken = false;
  let lastT = null;
  let roundKey = "";
  let shotIdx = 0;
  let stepIdx = 0;
  let flashIdx = 0;
  let killIdx = 0;
  let utilIdx = 0;
  let breakIdx = 0;
  let spikeIdx = 0;
  let lastSpikeBeepT = -99;
  let soundBudget = 0;
  let lastBudgetMs = 0;

  let shots = [];
  let steps = [];
  let flashes = [];
  let kills = [];
  let utilities = [];
  let wallBreaks = [];
  let spikes = [];
  let unitsPerMetre = 100;

  function ensureCtx() {
    if (audioBroken) return null;
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try {
        ctx = new AC();
        const len = Math.floor(ctx.sampleRate * 0.25);
        noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
        const ch = noiseBuf.getChannelData(0);
        for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
      } catch {
        ctx = null;
        noiseBuf = null;
        audioBroken = true;
        return null;
      }
    }
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    return ctx;
  }

  function allowSound() {
    const now = performance.now();
    if (now - lastBudgetMs > 250) {
      soundBudget = 0;
      lastBudgetMs = now;
    }
    if (soundBudget >= 6) return false;
    soundBudget++;
    return true;
  }

  function spatial(listener, x, y, maxDistM) {
    if (!listener) return { pan: 0, gain: 0.45 };
    const dx = (x - listener.x) / unitsPerMetre;
    const dy = (y - listener.y) / unitsPerMetre;
    const dist = Math.hypot(dx, dy);
    if (dist > maxDistM) return null;
    const gain = Math.max(0.05, 1 - dist / maxDistM) ** 1.5;
    if (dist < 0.8) return { pan: 0, gain: 0.9 };
    const bearing = Math.atan2(dy, dx);
    const yawRad = (listener.yaw * Math.PI) / 180;
    // Positive rel angle = to the right of listener yaw in VALORANT coordinates
    const rel = Math.atan2(Math.sin(bearing - yawRad), Math.cos(bearing - yawRad));
    return { pan: Math.max(-0.92, Math.min(0.92, Math.sin(rel))), gain };
  }

  function route(audio, pan, volume) {
    const g = audio.createGain();
    g.gain.setValueAtTime(Math.max(0.0001, volume), audio.currentTime);
    if (typeof audio.createStereoPanner === "function") {
      const p = audio.createStereoPanner();
      p.pan.setValueAtTime(pan, audio.currentTime);
      g.connect(p);
      p.connect(audio.destination);
    } else {
      g.connect(audio.destination);
    }
    return g;
  }

  function playStep(pan, gain) {
    const audio = ensureCtx();
    if (!audio || !noiseBuf || !allowSound()) return;
    const now = audio.currentTime;
    const src = audio.createBufferSource();
    src.buffer = noiseBuf;
    const filter = audio.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.setValueAtTime(240 + Math.random() * 60, now);
    filter.Q.setValueAtTime(1.4, now);
    const out = route(audio, pan, 0.16 * gain);
    out.gain.exponentialRampToValueAtTime(0.0001, now + 0.075);
    src.connect(filter);
    filter.connect(out);
    src.start(now);
    src.stop(now + 0.08);
  }

  function playShot(pan, gain, weapon, isMine) {
    const audio = ensureCtx();
    if (!audio || !noiseBuf || !allowSound()) return;
    const now = audio.currentTime;
    const w = String(weapon || "").toLowerCase();
    const silenced = /phantom|ghost|spectre/.test(w);
    const heavy = /guardian|operator|marshal|outlaw|sheriff|vandal/.test(w);
    const src = audio.createBufferSource();
    src.buffer = noiseBuf;
    const filter = audio.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.setValueAtTime(silenced ? 1450 : heavy ? 720 : 1050, now);
    filter.Q.setValueAtTime(silenced ? 1.8 : 0.9, now);
    const vol = (isMine ? 0.22 : 0.17) * gain * (silenced ? 0.72 : 1.0);
    const dur = silenced ? 0.055 : heavy ? 0.11 : 0.08;
    const out = route(audio, pan, vol);
    out.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    src.connect(filter);
    filter.connect(out);
    src.start(now);
    src.stop(now + dur + 0.01);
  }

  function playHit(isHead) {
    const audio = ensureCtx();
    if (!audio || !allowSound()) return;
    const now = audio.currentTime;
    const osc = audio.createOscillator();
    osc.type = isHead ? "triangle" : "sine";
    osc.frequency.setValueAtTime(isHead ? 1580 : 620, now);
    if (isHead) osc.frequency.exponentialRampToValueAtTime(2150, now + 0.05);
    const out = route(audio, 0, isHead ? 0.18 : 0.09);
    out.gain.exponentialRampToValueAtTime(0.0001, now + (isHead ? 0.12 : 0.05));
    osc.connect(out);
    osc.start(now);
    osc.stop(now + 0.13);
  }

  function playFlashPop(pan, gain, isBlindedSelf = false) {
    const audio = ensureCtx();
    if (!audio || !allowSound()) return;
    const now = audio.currentTime;
    const osc = audio.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(1900, now);
    osc.frequency.exponentialRampToValueAtTime(420, now + 0.18);
    const out = route(audio, pan, (isBlindedSelf ? 0.18 : 0.13) * gain);
    out.gain.exponentialRampToValueAtTime(0.0001, now + 0.19);
    osc.connect(out);
    osc.start(now);
    osc.stop(now + 0.2);

    if (isBlindedSelf) {
      // Gentle damped high-frequency ear-ring cue when the viewed player is flashed
      const ring = audio.createOscillator();
      ring.type = "sine";
      ring.frequency.setValueAtTime(3400, now);
      ring.frequency.exponentialRampToValueAtTime(2850, now + 0.65);
      const rOut = route(audio, 0, 0.045);
      rOut.gain.exponentialRampToValueAtTime(0.0001, now + 0.68);
      ring.connect(rOut);
      ring.start(now);
      ring.stop(now + 0.7);
    }
  }

  function playSpikeEvent(kind, pan, gain) {
    const audio = ensureCtx();
    if (!audio || !allowSound()) return;
    const now = audio.currentTime;
    const osc = audio.createOscillator();
    if (kind === "defuse") {
      osc.type = "triangle";
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.setValueAtTime(780, now + 0.08);
      osc.frequency.setValueAtTime(1040, now + 0.16);
      const out = route(audio, pan, 0.16 * gain);
      out.gain.exponentialRampToValueAtTime(0.0001, now + 0.34);
      osc.connect(out);
      osc.start(now);
      osc.stop(now + 0.35);
    } else if (kind === "plant") {
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(220, now);
      osc.frequency.exponentialRampToValueAtTime(440, now + 0.18);
      const out = route(audio, pan, 0.16 * gain);
      out.gain.exponentialRampToValueAtTime(0.0001, now + 0.26);
      osc.connect(out);
      osc.start(now);
      osc.stop(now + 0.27);
    } else {
      // Escalating spike countdown pulse beep
      osc.type = "sine";
      osc.frequency.setValueAtTime(kind === "beep_urgent" ? 1320 : 980, now);
      const out = route(audio, pan, (kind === "beep_urgent" ? 0.11 : 0.075) * gain);
      out.gain.exponentialRampToValueAtTime(0.0001, now + 0.085);
      osc.connect(out);
      osc.start(now);
      osc.stop(now + 0.09);
    }
  }

  function playUtilityCue(kind, pan, gain) {
    const audio = ensureCtx();
    if (!audio || !allowSound()) return;
    const now = audio.currentTime;
    if (kind === "wall" || kind === "wall_break") {
      // Crystalline ice crystallize or shatter chime
      const osc = audio.createOscillator();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(kind === "wall_break" ? 1420 : 640, now);
      osc.frequency.exponentialRampToValueAtTime(kind === "wall_break" ? 310 : 1260, now + 0.16);
      const out = route(audio, pan, (kind === "wall_break" ? 0.14 : 0.10) * gain);
      out.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);
      osc.connect(out);
      osc.start(now);
      osc.stop(now + 0.19);
      return;
    }
    if (!noiseBuf) return;
    const src = audio.createBufferSource();
    src.buffer = noiseBuf;
    const filter = audio.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.setValueAtTime(kind === "molly" ? 900 : 380, now);
    filter.Q.setValueAtTime(kind === "molly" ? 2.1 : 1.0, now);
    const out = route(audio, pan, 0.10 * gain);
    out.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
    src.connect(filter);
    filter.connect(out);
    src.start(now);
    src.stop(now + 0.17);
  }

  function playCue(type,pan,gain) {
    if (type==="pop") return playFlashPop(pan,gain);
    const audio=ensureCtx();
    if (!audio || !allowSound()) return;
    const now=audio.currentTime, bounce=type==="windup";
    const osc=audio.createOscillator(), duration=bounce ? .24 : .095;
    osc.type="triangle";
    osc.frequency.setValueAtTime(bounce?580:870,now);
    osc.frequency.exponentialRampToValueAtTime(bounce?1520:260,now+duration);
    const out=route(audio,pan,(bounce ? .17 : .09)*gain);
    out.gain.exponentialRampToValueAtTime(.0001,now+duration);
    osc.connect(out);
    osc.start(now);
    osc.stop(now+duration);
  }

  function playDeath() {
    const audio = ensureCtx();
    if (!audio || !allowSound()) return;
    const now = audio.currentTime;
    const osc = audio.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(185, now);
    osc.frequency.exponentialRampToValueAtTime(64, now + 0.24);
    const out = route(audio, 0, 0.24);
    out.gain.exponentialRampToValueAtTime(0.0001, now + 0.26);
    osc.connect(out);
    osc.start(now);
    osc.stop(now + 0.28);
  }

  function syncCursors(t) {
    shotIdx = 0;
    while (shotIdx < shots.length && shots[shotIdx][0] <= t) shotIdx++;
    stepIdx = 0;
    while (stepIdx < steps.length && steps[stepIdx][0] <= t) stepIdx++;
    flashIdx = 0;
    while (flashIdx < flashes.length && flashes[flashIdx].popT <= t) flashIdx++;
    killIdx = 0;
    while (killIdx < kills.length && kills[killIdx].t <= t) killIdx++;
    utilIdx = 0;
    while (utilIdx < utilities.length && utilities[utilIdx].t <= t) utilIdx++;
    breakIdx = 0;
    while (breakIdx < wallBreaks.length && wallBreaks[breakIdx].t <= t) breakIdx++;
    spikeIdx = 0;
    while (spikeIdx < spikes.length && spikes[spikeIdx].t <= t) spikeIdx++;
    lastSpikeBeepT = t;
    lastT = t;
  }

  function setRound(R, opts = {}) {
    unitsPerMetre = opts.unitsPerMetre || 100;
    roundKey = R ? `${R.map}:${R.round}` : "";
    shots = Array.isArray(R?.shots) ? R.shots : [];
    steps = Array.isArray(R?.intel?.steps) ? R.intel.steps : [];
    kills = Array.isArray(R?.kills) ? R.kills : [];
    flashes = (R?.flashes || []).filter(f => f.pop)
      .map(f => ({ source: f, popT: f.pop[0], x: f.pop[1], y: f.pop[2], hits: f.hits || [] }))
      .sort((a, b) => a.popT - b.popT);
    utilities = (R?.utility || [])
      .filter(u => u && Array.isArray(u.at))
      .map(u => ({ t: u.t, kind: u.kind, x: u.at[0], y: u.at[1] }))
      .sort((a, b) => a.t - b.t);
    wallBreaks = (R?.utility || [])
      .filter(u => u && u.kind === "wall" && u.broken_at != null && Array.isArray(u.at))
      .map(u => ({ t: u.broken_at, x: u.at[0], y: u.at[1] }))
      .sort((a, b) => a.t - b.t);
    spikes = (R?.spike || [])
      .filter(sp => sp && Array.isArray(sp.at))
      .map(sp => ({ t: sp.t, kind: sp.kind || "plant", x: sp.at[0], y: sp.at[1] }))
      .sort((a, b) => a.t - b.t);
    lastSpikeBeepT = -99;
    lastT = null;
    syncButton();
  }

  function syncButton() {
    if (!btnToggle) return;
    btnToggle.hidden = isReference || !roundKey;
    btnToggle.setAttribute("aria-pressed", String(enabled));
    btnToggle.textContent = enabled ? "Sound: on" : "Sound";
  }

  function toggle(force) {
    if (isReference) return false;
    enabled = force !== undefined ? !!force : !enabled;
    if (enabled) ensureCtx();
    lastT = null;
    syncButton();
    return enabled;
  }

  let running=false, cueSource=null, events=[];
  function update(t, playing, speed, listener, viewedId, selected, flight) {
    if (flight!==cueSource) {
      cueSource=flight;
      events=cueEvents(flight);
    }
    if (enabled && !isReference && speed<=2.05 && lastT!=null && (playing || running)
        && t>=lastT && t-lastT<.35) {
      for (const [type,point] of events) {
        if (point[0]>t || point[0]<lastT || (point[0]===lastT && (running || type!=="release"))) continue;
        const sp=spatial(listener,point[1],point[2],SHOT_RADIUS_M);
        if (sp) playCue(type,sp.pan,sp.gain);
      }
    }
    running=playing;
    if (!enabled || isReference || !playing || speed > 2.05) {
      if (t !== lastT) syncCursors(t);
      return;
    }
    if (lastT === null || t < lastT || t - lastT > 0.35) {
      syncCursors(t);
      return;
    }
    while (shotIdx < shots.length && shots[shotIdx][0] <= t) {
      const s = shots[shotIdx++];
      const isMine = s[1] === viewedId;
      const sp = isMine ? { pan: 0, gain: 1.0 } : spatial(listener, s[2], s[3], SHOT_RADIUS_M);
      if (sp) playShot(sp.pan, sp.gain, s[10], isMine);
      if (isMine && s[9]) playHit(!!s[11]);
    }
    while (stepIdx < steps.length && steps[stepIdx][0] <= t) {
      const st = steps[stepIdx++];
      if (st[1] === viewedId) continue;
      const sp = spatial(listener, st[2], st[3], SOUND_RADIUS_M);
      if (sp) playStep(sp.pan, sp.gain);
    }
    while (flashIdx < flashes.length && flashes[flashIdx].popT <= t) {
      const fl = flashes[flashIdx++];
      if (fl.source===selected) continue;
      const blindedSelf = !!viewedId && fl.hits.some(h => (h.player || h.puuid) === viewedId);
      const sp = blindedSelf ? { pan: 0, gain: 1.0 } : spatial(listener, fl.x, fl.y, SHOT_RADIUS_M);
      if (sp) playFlashPop(sp.pan, sp.gain, blindedSelf);
    }
    while (utilIdx < utilities.length && utilities[utilIdx].t <= t) {
      const u = utilities[utilIdx++];
      const sp = spatial(listener, u.x, u.y, SOUND_RADIUS_M);
      if (sp) playUtilityCue(u.kind, sp.pan, sp.gain);
    }
    while (breakIdx < wallBreaks.length && wallBreaks[breakIdx].t <= t) {
      const wb = wallBreaks[breakIdx++];
      const sp = spatial(listener, wb.x, wb.y, SOUND_RADIUS_M);
      if (sp) playUtilityCue("wall_break", sp.pan, sp.gain);
    }
    while (spikeIdx < spikes.length && spikes[spikeIdx].t <= t) {
      const spEv = spikes[spikeIdx++];
      const sp = spatial(listener, spEv.x, spEv.y, SHOT_RADIUS_M) || { pan: 0, gain: 0.45 };
      playSpikeEvent(spEv.kind, sp.pan, sp.gain);
    }
    // Escalating planted-spike countdown beeps
    let activePlant = null;
    let isDefused = false;
    for (let i = 0; i < spikes.length; i++) {
      if (spikes[i].t > t) break;
      if (spikes[i].kind === "plant") activePlant = spikes[i];
      else if (spikes[i].kind === "defuse") isDefused = true;
    }
    if (activePlant && !isDefused) {
      const age = t - activePlant.t;
      if (age >= 0.4 && age < 45) {
        const interval = age > 40 ? 0.16 : age > 35 ? 0.25 : age > 20 ? 0.5 : 1.0;
        if (t - lastSpikeBeepT >= interval) {
          lastSpikeBeepT = t;
          const sp = spatial(listener, activePlant.x, activePlant.y, SHOT_RADIUS_M);
          if (sp) playSpikeEvent(age > 35 ? "beep_urgent" : "beep", sp.pan, sp.gain);
        }
      }
    }
    while (killIdx < kills.length && kills[killIdx].t <= t) {
      const k = kills[killIdx++];
      if (k.victim === viewedId) playDeath();
    }
    lastT = t;
  }

  let unlockHandler = null;
  if (btnToggle) btnToggle.onclick = () => toggle();
  if (!isReference) {
    unlockHandler = () => {
      if (enabled) ensureCtx();
      removeEventListener("pointerdown", unlockHandler);
      removeEventListener("keydown", unlockHandler);
    };
    addEventListener("pointerdown", unlockHandler, { passive: true });
    addEventListener("keydown", unlockHandler, { passive: true });
  }
  syncButton();

  function dispose() {
    if (unlockHandler) {
      removeEventListener("pointerdown", unlockHandler);
      removeEventListener("keydown", unlockHandler);
      unlockHandler = null;
    }
    if (ctx) {
      ctx.close().catch(() => {});
      ctx = null;
    }
  }

  return {
    setRound,
    toggle,
    update,
    dispose,
    get enabled() { return enabled; },
  };
}
