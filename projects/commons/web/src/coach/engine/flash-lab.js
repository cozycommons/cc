import { HUD_FX, HYPOTHETICAL, ORDER, RECORDED, WORLD_FX } from "./replay-layers.js";
import { coachFetch } from "./coachBridge.js";
// 3D KAY/O Flash Grader overlay, forgiving green pop-flash alternative arcs,
// and interactive Flash Lab trajectory sandbox inside /watch3d.
import * as THREE from "three";

const MAX_DOTS = 96;
const LAB_THROWS = {
  underhand: { label: "Underhand", range: "Short", maxFuse: "1.0", input: "Right-click" },
  overhand: { label: "Overhand", range: "Long", maxFuse: "1.6", input: "Left-click" },
};
const SIM_STANDING_ERROR_M = 0.8;
const MAX_HOLDS = 16;

export function holdsLine(holds) {
  if (!holds || !Array.isArray(holds.spots) || !holds.spots.length) return "";
  const pct = (v) => `${Math.round(Number(v) * 100)}%`;
  return `${holds.site} site: blinds ${pct(holds.blinded_share)} of the usual Immortal+ holds, ${pct(holds.pop_share)} as pop-flashes. Early call: not yet shown to predict real blinds.`;
}
const ANCHOR_ZOOM = 4;

export function lineupFeel(lineup) {
  const aim = Number(lineup?.aim_wiggle_m);
  const step = Number(lineup?.step_wiggle_m);
  if (!Number.isFinite(aim) || !Number.isFinite(step)) return null;
  const worst = Math.max(aim, step);
  const grade = worst <= 1.5 ? "forgiving" : worst <= 3 ? "careful" : "tight";
  const lead = { forgiving: "Forgiving.", careful: "Careful.", tight: "Tight. Match the zoomed picture exactly." }[grade];
  return {
    grade,
    text: `${lead} Aim 1° off and the pop moves up to ${aim.toFixed(1)} m. Stand half a step off and it moves ${step.toFixed(1)} m.`,
  };
}

const GRADE_CLASSES = new Map([
  ["A", "fl-g-a"], ["B", "fl-g-b"], ["C", "fl-g-c"], ["D", "fl-g-d"], ["F", "fl-g-f"],
]);

function fmtClock(t) {
  const s = Math.max(0, Math.round(Number(t) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function esc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function makeTubeMesh(colorHex, opacity = 0.94) {
  const geo = new THREE.BufferGeometry();
  const mat = new THREE.MeshBasicMaterial({
    color: colorHex,
    ...WORLD_FX,
    opacity,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.visible = false;
  mesh.frustumCulled = false;
  mesh.renderOrder = ORDER.path;
  return mesh;
}

export function createFlashLab({
  scene,
  camera,
  _controls,
  W,
  dir,
  unitsPerMetre,
  panel,
  compareBar,
  btnToggle,
  matchId,
  onSeek,
  choosingSpot = () => false,
  onTeleportCamera,
  onLookFromEye,
  onOrbitPoint,
  onReturnEyes,
  onGetPlayerEye,
  onToggleOpen,
  onInspectChange,
  onFlashesLoaded,
  onInvalidate,
  onSnapshot,
  enabled,
}) {
  if (!enabled) {
    if (btnToggle) btnToggle.hidden = true;
    return null;
  }
  const group = new THREE.Group();
  scene.add(group);

  const actualTube = makeTubeMesh(RECORDED, 0.78);
  const altTube = makeTubeMesh(HYPOTHETICAL, 0.96);
  const actualPopMesh = new THREE.Mesh(
    new THREE.SphereGeometry(0.28, 14, 10),
    new THREE.MeshBasicMaterial({ color: RECORDED, ...WORLD_FX, opacity: 0.85 })
  );
  const altPopMesh = new THREE.Mesh(
    new THREE.SphereGeometry(0.36, 16, 12),
    new THREE.MeshBasicMaterial({ color: HYPOTHETICAL, ...WORLD_FX, opacity: 0.95 })
  );
  const altPopRing = new THREE.Mesh(
    new THREE.RingGeometry(0.45, 0.65, 24),
    new THREE.MeshBasicMaterial({ color: HYPOTHETICAL, side: THREE.DoubleSide, ...WORLD_FX, opacity: 0.85 })
  );
  actualPopMesh.renderOrder = altPopMesh.renderOrder = altPopRing.renderOrder = ORDER.guide;
  altPopRing.rotation.x = -Math.PI / 2;
  // Floating aim ring 4.5 m out along the suggested throw's aim direction so you see where to aim.
  const aimRing = new THREE.Mesh(
    new THREE.RingGeometry(0.14, 0.22, 24),
    new THREE.MeshBasicMaterial({ color: HYPOTHETICAL, side: THREE.DoubleSide, ...HUD_FX, opacity: 0.95 })
  );
  aimRing.renderOrder = ORDER.aim;
  const anchorMark = new THREE.Mesh(
    new THREE.RingGeometry(0.12, 0.2, 24),
    new THREE.MeshBasicMaterial({ color: 0xffe066, side: THREE.DoubleSide, ...HUD_FX, opacity: 0.95 })
  );
  anchorMark.renderOrder = ORDER.anchor;
  anchorMark.visible = false;
  // Animated flash orb + pop burst so you can WATCH the throw fly, bounce, and pop live.
  const simOrbMat = new THREE.MeshBasicMaterial({ color: HYPOTHETICAL, ...WORLD_FX, opacity: 0.98 });
  const simOrb = new THREE.Mesh(new THREE.SphereGeometry(0.16, 14, 10), simOrbMat);
  simOrb.renderOrder = ORDER.guide;
  const simBurstMat = new THREE.MeshBasicMaterial({ color: HYPOTHETICAL, ...WORLD_FX, opacity: 0 });
  const simBurst = new THREE.Mesh(new THREE.SphereGeometry(1, 18, 12), simBurstMat);
  simBurst.renderOrder = ORDER.guide;
  actualPopMesh.visible = false;
  altPopMesh.visible = false;
  altPopRing.visible = false;
  aimRing.visible = false;
  simOrb.visible = false;
  simBurst.visible = false;
  group.add(actualTube, altTube, actualPopMesh, altPopMesh, altPopRing, aimRing, anchorMark, simOrb, simBurst);

  const holdMats = {
    pop: new THREE.MeshBasicMaterial({ color: HYPOTHETICAL, side: THREE.DoubleSide, ...HUD_FX, opacity: 0.9 }),
    slow: new THREE.MeshBasicMaterial({ color: 0xffc65c, side: THREE.DoubleSide, ...HUD_FX, opacity: 0.9 }),
    miss: new THREE.MeshBasicMaterial({ color: 0xff6b6b, side: THREE.DoubleSide, ...HUD_FX, opacity: 0.75 }),
  };
  const holdGeo = new THREE.RingGeometry(0.35, 0.6, 28);
  const holdPool = Array.from({ length: MAX_HOLDS }, () => {
    const m = new THREE.Mesh(holdGeo, holdMats.miss);
    m.rotation.x = -Math.PI / 2;
    m.renderOrder = ORDER.aim;
    m.visible = false;
    group.add(m);
    return m;
  });

  // Pooled bounce rings (up to 4)
  const bounceGeo = new THREE.RingGeometry(0.18, 0.30, 18);
  const bounceMat = new THREE.MeshBasicMaterial({ color: 0xffd166, side: THREE.DoubleSide, ...WORLD_FX, opacity: 0.9 });
  const bounceRings = Array.from({ length: 4 }, () => {
    const m = new THREE.Mesh(bounceGeo, bounceMat);
    m.renderOrder = ORDER.guide;
    m.visible = false;
    group.add(m);
    return m;
  });

  // Pooled coverage dots for Flash Lab (green = pop-flash <=250 ms, amber = >250 ms)
  const dotGeo = new THREE.SphereGeometry(0.22, 10, 8);
  const dotMatPop = new THREE.MeshBasicMaterial({ color: HYPOTHETICAL, ...WORLD_FX, opacity: 0.88 });
  const dotMatSlow = new THREE.MeshBasicMaterial({ color: 0xffc65c, ...WORLD_FX, opacity: 0.72 });
  const dotPool = Array.from({ length: MAX_DOTS }, () => {
    const m = new THREE.Mesh(dotGeo, dotMatPop);
    m.renderOrder = ORDER.guide;
    m.visible = false;
    group.add(m);
    return m;
  });

  let open = false;
  let activeTab = "grade"; // "grade" | "lab"
  let currentMap = "";
  let currentMatchId = matchId || "";
  let currentRound = -1;
  let gradedFlashes = [];
  let loadingFlashes = false;
  let flashFetchPromise = null;
  let selectedFlashIdx = -1;
  let compareMode = "better"; // "yours" | "better" | "both"
  let camMode = "eyes"; // "eyes" | "orbit"
  let inspecting = false;
  let animPath = null; // [[t, x, y, z], ...]
  let animColor = HYPOTHETICAL;
  let animElapsed = 0;
  let singlePreview = false;
  let labKind = "underhand";
  let lastLabResult = null;
  let lastLabOrigin = null;
  let anchorShots = null;
  let lineupName = "";
  let savedThrows = [];
  let savedOpen = false;
  let savedAccess = "loading";
  let pendingAutoThrowId = null;
  let simSeq = 0;
  let previewPending = false;
  let disposed = false;
  let labError = "";
  let improvingIdx = -1;
  let improveNoteByIdx = new Map();
  let flashFetchSeq = 0;
  let roundToken = 0;

  function setInspecting(next) {
    const val = !!next;
    if (val === inspecting) return;
    inspecting = val;
    if (!val && compareBar) compareBar.hidden = true;
    onInspectChange?.(val);
  }

  function clear3d() {
    actualTube.visible = false;
    altTube.visible = false;
    actualPopMesh.visible = false;
    altPopMesh.visible = false;
    altPopRing.visible = false;
    aimRing.visible = false;
    anchorMark.visible = false;
    simOrb.visible = false;
    simBurst.visible = false;
    animPath = null;
    animElapsed = 0;
    singlePreview = false;
    for (const r of bounceRings) r.visible = false;
    for (const d of dotPool) d.visible = false;
    for (const h of holdPool) h.visible = false;
    setInspecting(false);
    onInvalidate?.();
  }

  function tick(dt) {
    if (!animPath || animPath.length < 2) {
      if (simOrb.visible || simBurst.visible) {
        simOrb.visible = false;
        simBurst.visible = false;
      }
      return false;
    }
    const t0 = animPath[0][0];
    const tEnd = animPath[animPath.length - 1][0];
    const flight = Math.max(0.35, tEnd - t0);
    const popDur = 0.55;
    const holdDur = 0.55;
    const cycle = flight + popDur + holdDur;
    animElapsed += Math.max(0, dt);
    if (singlePreview && animElapsed >= flight + popDur) {
      animPath = null;
      simOrb.visible = simBurst.visible = false;
      return true;
    }
    animElapsed %= cycle;
    simOrbMat.color.setHex(animColor);
    simBurstMat.color.setHex(animColor);
    if (animElapsed <= flight) {
      const targetT = t0 + animElapsed;
      let idx = 0;
      while (idx + 1 < animPath.length && animPath[idx + 1][0] < targetT) idx++;
      const a = animPath[idx];
      const b = animPath[Math.min(animPath.length - 1, idx + 1)];
      const span = Math.max(1e-4, b[0] - a[0]);
      const f = Math.max(0, Math.min(1, (targetT - a[0]) / span));
      const x = a[1] + (b[1] - a[1]) * f;
      const y = a[2] + (b[2] - a[2]) * f;
      const z = a[3] + (b[3] - a[3]) * f;
      simOrb.position.copy(W(x, y, z));
      simOrb.visible = true;
      simBurst.visible = false;
    } else if (animElapsed <= flight + popDur) {
      const k = (animElapsed - flight) / popDur;
      const lastPt = animPath[animPath.length - 1];
      simOrb.visible = false;
      simBurst.position.copy(W(lastPt[1], lastPt[2], lastPt[3]));
      simBurst.scale.setScalar(0.35 + 2.4 * k);
      simBurstMat.opacity = 0.72 * (1 - k);
      simBurst.visible = true;
    } else {
      simOrb.visible = false;
      simBurst.visible = false;
    }
    return true;
  }

  function setArc(mesh, pts, radius = 0.045) {
    if (!Array.isArray(pts) || pts.length < 2) {
      mesh.visible = false;
      return;
    }
    const raw = pts.map((p) => W(p[1], p[2], p[3]));
    // Deduplicate identical consecutive points so TubeGeometry never sees zero-length tangents.
    const verts = [raw[0]];
    for (let i = 1; i < raw.length; i++) {
      if (raw[i].distanceToSquared(verts[verts.length - 1]) > 1e-4) verts.push(raw[i]);
    }
    if (verts.length < 2) {
      mesh.visible = false;
      return;
    }
    const curve = new THREE.CatmullRomCurve3(verts, false, "centripetal", 0.25);
    const segs = Math.min(96, Math.max(16, verts.length * 4));
    mesh.geometry.dispose();
    mesh.geometry = new THREE.TubeGeometry(curve, segs, radius, 8, false);
    mesh.visible = true;
  }

  function renderCompareBar(f) {
    if (!compareBar || !f) return;
    const alt = f.alternative;
    const hasAlt = !!alt;
    const kindLabel = f.kind || (f.agent ? `${f.agent} flash` : "Flash");
    const yoursNote = f.reason || "Your throw.";
    const betterNote = alt
      ? alt.summary
      : (f.is_kayo === false
          ? `3D green bounce solver is calibrated for KAY/O flashes. Watch this ${kindLabel} arc in Orbit 3D to check your corner spacing and teammates.`
          : "The simulator has no verified alternative for this throw.");
    compareBar.innerHTML =
      `<div class="fc-top">` +
      `<div class="fc-seg" role="group" aria-label="Compare flash throws">` +
      `<button type="button" class="fc-btn yours${compareMode === "yours" ? " on" : ""}" data-fc-mode="yours">${esc(kindLabel)} (${f.path_source === "estimated" ? "Estimated arc" : "Orange"})</button>` +
      (hasAlt ? `<button type="button" class="fc-btn${compareMode === "better" ? " on" : ""}" data-fc-mode="better">Better KAY/O throw (Green)</button>` : "") +
      (hasAlt ? `<button type="button" class="fc-btn${compareMode === "both" ? " on" : ""}" data-fc-mode="both">Both</button>` : "") +
      `</div>` +
      `<div class="fc-seg" role="group" aria-label="Camera angle">` +
      `<button type="button" class="fc-btn${camMode === "eyes" ? " on" : ""}" data-fc-cam="eyes">Your eyes</button>` +
      `<button type="button" class="fc-btn${camMode === "orbit" ? " on" : ""}" data-fc-cam="orbit">Orbit 3D</button>` +
      `<button type="button" class="fc-btn" data-fc-exit="1">Back to clip</button>` +
      `</div>` +
      `</div>` +
      `<div class="fc-diff">` +
      `<div class="fc-col yours"><strong>${esc(kindLabel)} · Grade ${esc(f.grade)}</strong>${esc(yoursNote)}</div>` +
      `<div class="fc-col better"><strong>${hasAlt ? `Better throw${alt?.forgiving ? " · Forgiving (±1°)" : ""}` : "Next time"}</strong>${esc(betterNote)}</div>` +
      `</div>` +
      `<div class="fc-hint">${camMode === "eyes" ? "Standing at your exact throw spot · Drag to look around · Watch the glowing orb fly and pop" : "Orbiting around the flash pop · Drag to spin, scroll to zoom · Press Esc to return"}</div>`;
    compareBar.hidden = false;
    for (const b of compareBar.querySelectorAll("[data-fc-mode]")) {
      b.onclick = () => {
        compareMode = b.dataset.fcMode;
        showReplayFlash(selectedFlashIdx, compareMode !== "yours", { mode: compareMode, cam: camMode });
      };
    }
    for (const b of compareBar.querySelectorAll("[data-fc-cam]")) {
      b.onclick = () => {
        camMode = b.dataset.fcCam;
        showReplayFlash(selectedFlashIdx, compareMode !== "yours", { mode: compareMode, cam: camMode });
      };
    }
    const exitBtn = compareBar.querySelector("[data-fc-exit]");
    if (exitBtn) {
      exitBtn.onclick = () => {
        clear3d();
        onReturnEyes?.();
        if (open) renderPanel();
      };
    }
  }

  function placeFlashCamera(origin, yaw, pitch, popPt) {
    if (!origin) return;
    const oW = W(origin.x, origin.y, origin.z);
    if (camMode === "orbit" && Array.isArray(popPt) && popPt.length >= 4) {
      const pW = W(popPt[1], popPt[2], popPt[3]);
      const mid = oW.clone().add(pW).multiplyScalar(0.5);
      const span = pW.clone().sub(oW);
      span.y = 0;
      const dist = Math.max(4.5, Math.min(12, span.length() * 0.9 + 3.0));
      const side = span.lengthSq() > 0.05 ? new THREE.Vector3(-span.z, 0, span.x).normalize() : new THREE.Vector3(1, 0, 0);
      const camW = mid.clone().addScaledVector(side, dist * 0.72).addScaledVector(span.lengthSq() > 0.05 ? span.clone().normalize() : new THREE.Vector3(0, 0, 1), -dist * 0.55);
      camW.y = Math.max(oW.y, pW.y) + 3.4;
      onOrbitPoint?.(camW, mid);
    } else if (typeof yaw === "number" && typeof pitch === "number") {
      onLookFromEye?.({ x: origin.x, y: origin.y, z: origin.z, yaw, pitch });
    }
  }

  function showReplayFlash(idx, showAlt = true, opts = {}) {
    clear3d();
    const f = gradedFlashes[idx];
    if (!f) return;
    selectedFlashIdx = idx;
    const hasAlt = !!f.alternative;
    compareMode = opts.mode || (showAlt && hasAlt ? "better" : "yours");
    if (!hasAlt && compareMode !== "yours") compareMode = "yours";
    camMode = opts.cam || "eyes";
    setInspecting(true);

    const showYours = compareMode === "yours" || compareMode === "both";
    const showBetter = hasAlt && (compareMode === "better" || compareMode === "both");

    if (showYours && Array.isArray(f.actual_path) && f.actual_path.length >= 2) {
      setArc(actualTube, f.actual_path, compareMode === "yours" ? 0.05 : 0.032);
    }
    if (showYours && Array.isArray(f.actual_pop) && f.actual_pop.length >= 4) {
      actualPopMesh.position.copy(W(f.actual_pop[1], f.actual_pop[2], f.actual_pop[3]));
      actualPopMesh.visible = true;
    }
    if (showBetter) {
      const alt = f.alternative;
      setArc(altTube, alt.path, 0.052);
      if (Array.isArray(alt.pop) && alt.pop.length >= 4) {
        const pv = W(alt.pop[1], alt.pop[2], alt.pop[3]);
        altPopMesh.position.copy(pv);
        altPopRing.position.copy(pv);
        altPopMesh.visible = true;
        altPopRing.visible = true;
      }
      const bs = Array.isArray(alt.bounces) ? alt.bounces : [];
      for (let i = 0; i < bounceRings.length; i++) {
        if (i < bs.length) {
          bounceRings[i].position.copy(W(bs[i][1], bs[i][2], bs[i][3]));
          bounceRings[i].visible = true;
        } else {
          bounceRings[i].visible = false;
        }
      }
    }

    onSeek?.(f.t, "");
    const playerEye = onGetPlayerEye?.();
    const fallbackStart = (showBetter ? f.alternative?.path : f.actual_path)?.[0];
    const origin = playerEye
      ? { x: playerEye.x, y: playerEye.y, z: playerEye.z }
      : (Array.isArray(fallbackStart) ? { x: fallbackStart[1], y: fallbackStart[2], z: fallbackStart[3] } : null);

    if (showBetter && f.alternative) {
      const alt = f.alternative;
      animPath = Array.isArray(alt.path) && alt.path.length >= 2 ? alt.path : null;
      animColor = HYPOTHETICAL;
      animElapsed = 0;
      if (origin && typeof alt.yaw === "number" && typeof alt.pitch === "number") {
        const oW = W(origin.x, origin.y, origin.z);
        const lookDir = dir(alt.yaw, alt.pitch);
        aimRing.position.copy(oW).addScaledVector(lookDir, 4.5);
        aimRing.lookAt(oW);
        aimRing.visible = true;
        placeFlashCamera(origin, alt.yaw, alt.pitch, alt.pop);
      }
    } else {
      animPath = Array.isArray(f.actual_path) && f.actual_path.length >= 2 ? f.actual_path : null;
      animColor = RECORDED;
      animElapsed = 0;
      if (origin) {
        let yaw = playerEye?.yaw ?? 0;
        let pitch = playerEye?.pitch ?? 0;
        if (Array.isArray(f.actual_path) && f.actual_path.length >= 2) {
          const p0 = f.actual_path[0];
          const p1 = f.actual_path[Math.min(3, f.actual_path.length - 1)];
          const dx = p1[1] - p0[1], dy = p1[2] - p0[2], dz = p1[3] - p0[3];
          if (Math.hypot(dx, dy, dz) > 5) {
            yaw = Math.atan2(dy, dx) * (180 / Math.PI);
            pitch = Math.atan2(dz, Math.hypot(dx, dy)) * (180 / Math.PI);
          }
        }
        placeFlashCamera(origin, yaw, pitch, f.actual_pop);
      }
    }
    for (const r of bounceRings) {
      if (r.visible) r.lookAt(camera.position);
    }
    renderCompareBar(f);
    onInvalidate?.();
    if (open) renderPanel();
  }

  async function openBestComparison(targetT = null) {
    if (loadingFlashes && flashFetchPromise) {
      try { await flashFetchPromise; } catch {}
    }
    if (!gradedFlashes.length) return false;
    let idx = 0;
    if (typeof targetT === "number") {
      let bestDist = Infinity;
      for (let i = 0; i < gradedFlashes.length; i++) {
        const d = Math.abs(gradedFlashes[i].t - targetT);
        if (d < bestDist) { bestDist = d; idx = i; }
      }
    }
    const f = gradedFlashes[idx];
    // If no clean green pop-flash existed from this spot, open Orbit 3D on the orange throw so you clearly see who got blinded!
    showReplayFlash(idx, !!f.alternative, {
      mode: f.alternative ? "better" : "yours",
      cam: f.alternative ? "eyes" : "orbit",
    });
    return true;
  }

  function showLabResult(res) {
    clear3d();
    if (!res) return;
    setArc(altTube, res.path, 0.05);
    if (Array.isArray(res.path) && res.path.length >= 2) {
      animPath = res.path;
      animColor = HYPOTHETICAL;
      singlePreview = true;
    }
    if (Array.isArray(res.pop) && res.pop.length >= 4) {
      const pv = W(res.pop[1], res.pop[2], res.pop[3]);
      altPopMesh.position.copy(pv);
      altPopRing.position.copy(pv);
      altPopMesh.visible = true;
      altPopRing.visible = true;
    }
    const bs = Array.isArray(res.bounces) ? res.bounces : [];
    for (let i = 0; i < bounceRings.length; i++) {
      if (i < bs.length) {
        bounceRings[i].position.copy(W(bs[i][1], bs[i][2], bs[i][3]));
        bounceRings[i].lookAt(camera.position);
        bounceRings[i].visible = true;
      } else {
        bounceRings[i].visible = false;
      }
    }
    const cov = Array.isArray(res.coverage) ? res.coverage : [];
    for (let i = 0; i < dotPool.length; i++) {
      if (i < cov.length) {
        const c = cov[i];
        dotPool[i].position.copy(W(c[0], c[1], c[2]));
        dotPool[i].material = c[3] <= 250 ? dotMatPop : dotMatSlow;
        dotPool[i].visible = true;
      } else {
        dotPool[i].visible = false;
      }
    }
    onInvalidate?.();
  }

  function currentCameraPoseCm() {
    const v = camera.getWorldDirection(new THREE.Vector3());
    const pitch = Math.asin(Math.max(-1, Math.min(1, v.y))) * (180 / Math.PI);
    const yaw = Math.atan2(v.z, v.x) * (180 / Math.PI);
    return {
      x: camera.position.x * unitsPerMetre,
      y: camera.position.z * unitsPerMetre,
      z: camera.position.y * unitsPerMetre,
      yaw,
      pitch,
    };
  }

  async function runLabSimulate(customPose = null, name = "") {
    if (!currentMap || disposed || (!customPose && choosingSpot())) return;
    const pose = customPose || currentCameraPoseCm();
    const reqMap = currentMap;
    const mySeq = ++simSeq;
    pendingAutoThrowId = null;
    savedOpen = false;
    lineupName = name;
    lastLabOrigin = pose;
    lastLabResult = null;
    anchorShots = null;
    labError = "";
    previewPending = true;
    clear3d();
    if (open && activeTab === "lab") renderPanel();
    try {
      const res = await coachFetch("/api/flash-lab/simulate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          map: reqMap,
          x: pose.x,
          y: pose.y,
          z: pose.z,
          yaw: pose.yaw,
          pitch: pose.pitch,
          kind: labKind,
        }),
      });
      if (disposed || mySeq !== simSeq || !open || reqMap !== currentMap) return;
      if (!res.ok) {
        let msg = `Simulation failed (HTTP ${res.status}).`;
        try {
          const errData = await res.json();
          if (errData?.error || errData?.detail) msg = errData.error || errData.detail;
        } catch {}
        if (disposed || mySeq !== simSeq || !open || reqMap !== currentMap) return;
        labError = msg;
        return;
      }
      const nextResult = await res.json();
      if (disposed || mySeq !== simSeq || !open || reqMap !== currentMap) return;
      lastLabResult = nextResult;
      showLabResult(lastLabResult);
      showHolds(nextResult.holds);
      showAnchor(pose, nextResult.lineup);
    } catch (err) {
      if (disposed || mySeq !== simSeq || !open || reqMap !== currentMap) return;
      labError = err?.message || "Could not simulate throw right now.";
    } finally {
      if (!disposed && mySeq === simSeq) {
        previewPending = false;
        if (open && activeTab === "lab") renderPanel();
      }
    }
  }

  function showHolds(holds) {
    const spots = Array.isArray(holds?.spots) ? holds.spots : [];
    const top = Math.max(...spots.map((s) => Number(s.share) || 0), 0.001);
    holdPool.forEach((m, i) => {
      const s = spots[i];
      m.visible = !!s;
      if (!s) return;
      m.position.copy(W(s.x, s.y, s.eye_z - 155));
      m.material = s.pop_flash ? holdMats.pop : s.blinded ? holdMats.slow : holdMats.miss;
      m.scale.setScalar(0.7 + 0.8 * Math.sqrt((Number(s.share) || 0) / top));
    });
    onInvalidate?.();
  }

  function showAnchor(pose, lineup) {
    const point = lineup?.anchor?.point;
    if (Array.isArray(point) && point.length === 3) {
      anchorMark.position.copy(W(point[0], point[1], point[2]));
      anchorMark.lookAt(W(pose.x, pose.y, pose.z));
      anchorMark.visible = true;
    }
    anchorShots = onSnapshot && lineup
      ? { full: onSnapshot(pose, 1), zoom: onSnapshot(pose, ANCHOR_ZOOM) }
      : null;
    onInvalidate?.();
  }

  function renderAnchor() {
    const lineup = lastLabResult?.lineup;
    if (!lineup) return "";
    const anchor = lineup.anchor;
    const feel = lineupFeel(lineup);
    const where = anchor
      ? `Put your crosshair on the spot in the zoomed picture, ${anchor.distance_m} m away. It is ringed in yellow on the map.`
      : "Your crosshair points at open sky. Aim at a wall or roof edge you can find again.";
    const shots = anchorShots?.full && anchorShots?.zoom
      ? `<div class="fl-shots">
          <figure class="fl-shot"><img src="${anchorShots.full}" alt="Your view from this spot with the crosshair in the middle"><i class="fl-xhair" aria-hidden="true"></i><figcaption>Your view</figcaption></figure>
          <figure class="fl-shot"><img src="${anchorShots.zoom}" alt="The crosshair zoomed in ${ANCHOR_ZOOM} times"><i class="fl-xhair" aria-hidden="true"></i><figcaption>Crosshair, ${ANCHOR_ZOOM}× zoom</figcaption></figure>
        </div>`
      : "";
    return `<section class="fl-anchor" aria-label="Aim here">
      <strong>Aim here</strong>
      ${shots}
      <p>${esc(where)}</p>
      ${feel ? `<p class="fl-feel" data-grade="${feel.grade}">${esc(feel.text)}</p>` : ""}
      <p class="fl-note">Simulated pops land within about ${SIM_STANDING_ERROR_M} m of real standing throws.</p>
    </section>`;
  }

  async function loadSavedThrows() {
    if (!currentMap) return;
    const reqMap = currentMap;
    const token = roundToken;
    try {
      const res = await coachFetch("/api/flash-lab/saved?" + new URLSearchParams({ map: reqMap }));
      if (!res.ok) throw new Error(`Could not load saved lineups (HTTP ${res.status}).`);
      const d = await res.json();
      if (token !== roundToken) return;
      savedAccess = d.access || "playbook";
      savedThrows = Array.isArray(d.items) ? d.items : [];
      if (pendingAutoThrowId) {
        const wantedId = pendingAutoThrowId;
        pendingAutoThrowId = null;
        const target = savedThrows.find((it) => it.id === wantedId);
        if (target && open && activeTab === "lab") {
          labError = "";
          teleportToSaved(target);
          return;
        }
        if (!target) labError = savedAccess === "guest" ? "Sign in to open your saved lineups." : "Saved throw was not found on this map (it may have been deleted).";
      }
      if (open && activeTab === "lab") renderPanel();
    } catch (err) {
      if (token !== roundToken) return;
      savedAccess = "error";
      labError = err?.message || "Could not load saved lineups.";
      if (open && activeTab === "lab") renderPanel();
    }
  }

  async function requestBetterThrow(idx) {
    const f = gradedFlashes[idx];
    if (!f || !currentMatchId || currentRound < 0 || !f.grade_id || improvingIdx >= 0) return;
    const reqToken = roundToken;
    const startSelected = selectedFlashIdx;
    improvingIdx = idx;
    improveNoteByIdx.delete(idx);
    renderPanel();
    try {
      const res = await coachFetch(`/api/replays/${encodeURIComponent(currentMatchId)}/rounds/${currentRound}/flashes/improve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grade_id: f.grade_id, throw_t: f.t }),
      });
      if (reqToken !== roundToken) return;
      const d = await res.json();
      if (reqToken !== roundToken) return;
      if (!res.ok) throw new Error(d?.error || `HTTP ${res.status}`);
      if (d.alternative) {
        if (!gradedFlashes[idx]) return;
        gradedFlashes[idx] = { ...gradedFlashes[idx], alternative: d.alternative };
        improvingIdx = -1;
        if (open && activeTab === "grade" && selectedFlashIdx === startSelected) {
          showReplayFlash(idx, true);
        }
        return;
      }
      improveNoteByIdx.set(idx, d.note || "No cleaner 0-team-flash angle found from this spot.");
    } catch (err) {
      if (reqToken !== roundToken) return;
      improveNoteByIdx.set(idx, err?.message || "Could not search alternative throw.");
    } finally {
      if (reqToken === roundToken) {
        improvingIdx = -1;
        if (open && activeTab === "grade") renderPanel();
      }
    }
  }

  async function saveCurrentThrow(name) {
    if (!currentMap || !lastLabOrigin || !name.trim()) return;
    const token = roundToken;
    const preview = simSeq;
    try {
      const res = await coachFetch("/api/flash-lab/saved", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          map: currentMap,
          name: name.trim(),
          kind: labKind,
          x: lastLabOrigin.x,
          y: lastLabOrigin.y,
          z: lastLabOrigin.z,
          yaw: lastLabOrigin.yaw,
          pitch: lastLabOrigin.pitch,
          verdict: lastLabResult?.verdict || "",
        }),
      });
      if (!res.ok) throw new Error("Could not save this lineup. Try again.");
      const d = await res.json();
      if (token !== roundToken) return;
      savedThrows = Array.isArray(d.items) ? d.items : savedThrows;
      if (preview === simSeq) {
        lineupName = name.trim();
        labError = "";
      }
    } catch (err) {
      if (token !== roundToken || preview !== simSeq) return;
      labError = err.message;
    }
    if (open && activeTab === "lab") renderPanel();
  }

  async function deleteSavedThrow(id) {
    const token = roundToken;
    try {
      const res = await coachFetch("/api/flash-lab/saved", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete", id, map: currentMap }),
      });
      if (!res.ok) throw new Error("Could not delete this lineup. Try again.");
      if (token !== roundToken) return;
      savedThrows = savedThrows.filter((it) => it.id !== id);
      labError = "";
    } catch (err) {
      if (token !== roundToken) return;
      labError = err.message;
    }
    if (open && activeTab === "lab") renderPanel();
  }

  function teleportToSaved(item) {
    if (!item || !Array.isArray(item.eye)) return;
    labKind = item.kind === "underhand" ? "underhand" : "overhand";
    const pose = { x: item.eye[0], y: item.eye[1], z: item.eye[2], yaw: item.yaw, pitch: item.pitch };
    onTeleportCamera?.(pose);
    runLabSimulate(pose, item.name);
  }

  function syncButton() {
    if (!btnToggle) return;
    const canShow = !!currentMap;
    btnToggle.hidden = !canShow;
    btnToggle.setAttribute("aria-pressed", String(canShow && open));
    if (gradedFlashes.length) {
      btnToggle.textContent = `Flash Lab (${gradedFlashes.length})`;
    } else {
      btnToggle.textContent = "Flash Lab";
    }
    if (panel) panel.hidden = !(canShow && open);
  }

  function renderGradeTab() {
    if (loadingFlashes) return `<div class="fl-empty">Grading flashes on 3D walls...</div>`;
    if (!gradedFlashes.length) {
      return `<div class="fl-empty">No flash casts were recorded for you this round. Switch to Sandbox to test your own bounce angles on ${esc(currentMap)}.</div>`;
    }
    return gradedFlashes
      .map((f, idx) => {
        const cls = GRADE_CLASSES.get(String(f.grade).toUpperCase()) || "";
        const active = idx === selectedFlashIdx ? " active" : "";
        const dodgeTxt = Number.isFinite(f.dodge_ms) ? `${f.dodge_ms} ms · ${f.dodge_label}` : f.dodge_label;
        const pathNote = f.path_source === "estimated" ? "Estimated path" : f.path_source === "recorded" ? "Recorded path" : "Path unavailable";
        const noteTxt = improveNoteByIdx.get(idx);
        const canImprove = !f.alternative && f.is_kayo && f.grade_id && ["C", "D", "F"].includes(String(f.grade || "").toUpperCase());
        const altHtml = f.alternative
          ? `<div class="fl-alt">` +
            `<div class="fl-alt-head">Better throw ${f.alternative.forgiving ? "· forgiving (±1°)" : ""}</div>` +
            `<p>${esc(f.alternative.summary)}</p>` +
            `<div class="fl-seg">` +
            `<button type="button" class="fl-btn primary" data-alt="${idx}">Aim at green arc in 3D</button>` +
            (idx === selectedFlashIdx ? `<button type="button" class="fl-btn" data-back-eyes="1">Back to Your eyes</button>` : "") +
            `</div>` +
            `</div>`
          : canImprove
            ? `<div class="fl-alt">` +
              `<div class="fl-seg">` +
              `<button type="button" class="fl-btn primary" data-improve="${idx}"${improvingIdx >= 0 ? " disabled" : ""}>${improvingIdx === idx ? "Searching 3D walls…" : "Find better throw in 3D"}</button>` +
              `</div>` +
              (noteTxt ? `<p class="fl-empty">${esc(noteTxt)}</p>` : "") +
              `</div>`
            : "";
        return (
          `<article class="fl-card${active}">` +
          `<div class="fl-card-head">` +
          `<span class="fl-grade ${cls}">${esc(f.grade)}</span>` +
          `<span class="fl-meta">${esc(fmtClock(f.t))} · ${esc(f.kind)} · ${pathNote} · ${esc(dodgeTxt)}</span>` +
          `<button type="button" class="fl-btn" data-watch="${idx}">Watch</button>` +
          `</div>` +
          `<p class="fl-reason">${esc(f.reason)}</p>` +
          altHtml +
          `</article>`
        );
      })
      .join("");
  }

  function renderLineups() {
    let content;
    if (savedAccess === "loading") {
      content = '<p class="fl-empty">Loading saved lineups…</p>';
    } else if (savedAccess === "guest") {
      content = '<p class="fl-empty">Sign in to Tape to save and load your own lineups.</p>';
    } else if (savedAccess === "shared") {
      content = '<p class="fl-empty">Saved lineups are private. Open the map in your own Tape library to use them.</p>';
    } else if (savedAccess === "error") {
      content = '<button type="button" class="fl-btn" id="fl-saved-retry">Reload lineups</button>';
    } else if (!savedThrows.length) {
      content = `<p class="fl-empty">No saved lineups on ${esc(currentMap)} yet. Preview a throw and save it here.</p>`;
    } else {
      content = savedThrows.map((item) => {
        const side = item.side === "defense" ? "Defense · " : item.side === "attack" ? "Attack · " : "";
        const label = item.kind === "underhand" ? LAB_THROWS.underhand.label : LAB_THROWS.overhand.label;
        return `<div class="fl-saved-row">
          <button type="button" class="fl-saved-go" data-load="${esc(item.id)}">
            <strong>${esc(item.name)}</strong><span>${side}${label}</span>
          </button>
          <button type="button" class="fl-del" data-del="${esc(item.id)}" aria-label="Delete ${esc(item.name)}">✕</button>
        </div>`;
      }).join("");
    }
    return `<div class="fl-saved" id="fl-saved" ${savedOpen ? "" : "hidden"}>${content}</div>`;
  }

  function renderLabTab() {
    const selected = LAB_THROWS[labKind];
    const picking = choosingSpot();
    const fuse = Number.isFinite(lastLabResult?.fuse_s) ? `${lastLabResult.fuse_s} s` : "Unavailable";
    const bounces = Array.isArray(lastLabResult?.bounces) ? lastLabResult.bounces.length : 0;
    const saveForm = savedAccess === "playbook"
      ? `<form class="fl-save-row" id="fl-save-form">
          <input id="fl-save-name" maxlength="60" placeholder="Name this lineup" aria-label="Lineup name" required>
          <button type="submit" class="fl-btn primary">Save</button>
        </form>`
      : "";
    const result = lastLabResult
      ? `<div class="fl-res">
          <strong>${lineupName ? esc(lineupName) + " · " : ""}${selected.label} · ${fuse}${bounces ? ` · ${bounces} bounce${bounces === 1 ? "" : "s"}` : ""}</strong>
          <p>${esc(lastLabResult.verdict)}</p>
          ${holdsLine(lastLabResult.holds) ? `<p class="fl-holds">${esc(holdsLine(lastLabResult.holds))}</p>` : ""}
          <div class="fl-legend"><span><i style="background:#4ef2a1"></i>Pop-flash (&le;250 ms)</span><span><i style="background:#ffc65c"></i>Telegraphed</span>${lastLabResult.holds ? '<span><i style="background:#ff6b6b"></i>Hold missed</span>' : ""}</div>
          ${renderAnchor()}
          ${saveForm}
        </div>`
      : "";
    const choices = Object.entries(LAB_THROWS).map(([kind, spec]) =>
      `<button type="button" class="fl-throw" data-kind="${kind}" aria-pressed="${kind === labKind}">
        <strong>${spec.label}<span aria-hidden="true">✓</span></strong>
        <small>${spec.range} · ${spec.maxFuse} s max</small>
      </button>`
    ).join("");
    const hasReplay = Boolean(currentMatchId && currentRound >= 0);
    const count = savedAccess === "playbook" ? ` (${savedThrows.length})` : "";
    const previewText = picking ? "Pick a floor to preview" : `Preview ${labKind}`;
    return `<div class="fl-lab-controls">
      <div class="fl-throw-head">
        <strong>KAY/O <span>FLASH/drive</span></strong>
        <button type="button" id="fl-saved-toggle" aria-controls="fl-saved" aria-expanded="${savedOpen}" aria-label="Saved lineups${count} on ${esc(currentMap)}">Saved${count}</button>
      </div>
      ${renderLineups()}
      <div class="fl-throws" role="group" aria-label="KAY/O FLASH/drive throw">${choices}</div>
      <div class="fl-actions">
        <button type="button" class="fl-btn primary" id="fl-sim-btn" aria-busy="${previewPending}"${picking ? " disabled" : ""}>${previewText}${picking ? "" : ' <kbd>T</kbd>'}</button>
        ${hasReplay ? '<button type="button" class="fl-btn" id="fl-snap-btn" title="Preview from your player’s position">My spot</button>' : ""}
        ${lastLabOrigin ? `<button type="button" class="fl-btn" id="fl-clear-btn">${previewPending ? "Cancel" : "Clear"}</button>` : ""}
      </div>
    </div>
    ${labError ? `<p class="fl-empty" role="alert">${esc(labError)}</p>` : ""}
    ${previewPending ? `<p class="fl-preview-status" role="status">Calculating the ${labKind} throw on ${esc(currentMap)}…</p>` : result}
    <p class="fl-empty">${selected.input} in game. Bounces can shorten the fuse.</p>`;
  }

  function renderPanel() {
    if (!panel) return;
    const hasReplay = Boolean(currentMatchId && currentRound >= 0);
    if (!hasReplay && activeTab !== "lab") activeTab = "lab";
    const focused = panel.contains(document.activeElement) ? document.activeElement : null;
    panel.innerHTML =
      `<div class="fl-head">` +
      `<div class="fl-tabs">` +
      (hasReplay
        ? `<button type="button" class="fl-tab${activeTab === "grade" ? " on" : ""}" data-tab="grade">Round grades${gradedFlashes.length ? ` (${gradedFlashes.length})` : ""}</button>`
        : "") +
      `<button type="button" class="fl-tab${activeTab === "lab" ? " on" : ""}" data-tab="lab">Sandbox</button>` +
      `</div>` +
      `<button type="button" class="fl-close" aria-label="Close Flash Lab">✕</button>` +
      `</div>` +
      `<div class="fl-body">${activeTab === "grade" && hasReplay ? renderGradeTab() : renderLabTab()}</div>`;

    for (const b of panel.querySelectorAll("[data-tab]")) {
      b.onclick = () => {
        if (previewPending && b.dataset.tab !== "lab") resetPreview();
        activeTab = b.dataset.tab;
        renderPanel();
      };
    }
    const closeBtn = panel.querySelector(".fl-close");
    if (closeBtn) closeBtn.onclick = () => toggle(false);

    for (const b of panel.querySelectorAll("[data-watch]")) {
      b.onclick = () => showReplayFlash(Number(b.dataset.watch), false);
    }
    for (const b of panel.querySelectorAll("[data-alt]")) {
      b.onclick = () => showReplayFlash(Number(b.dataset.alt), true);
    }
    for (const b of panel.querySelectorAll("[data-improve]")) {
      b.onclick = () => requestBetterThrow(Number(b.dataset.improve));
    }
    for (const b of panel.querySelectorAll("[data-back-eyes]")) {
      b.onclick = () => {
        clear3d();
        onReturnEyes?.();
        renderPanel();
      };
    }
    const savedToggle = panel.querySelector("#fl-saved-toggle");
    if (savedToggle) savedToggle.onclick = () => {
      savedOpen = !savedOpen;
      savedToggle.setAttribute("aria-expanded", String(savedOpen));
      panel.querySelector("#fl-saved").hidden = !savedOpen;
    };
    const savedRetry = panel.querySelector("#fl-saved-retry");
    if (savedRetry) savedRetry.onclick = () => {
      savedAccess = "loading";
      labError = "";
      renderPanel();
      loadSavedThrows();
    };
    for (const b of panel.querySelectorAll("[data-kind]")) {
      b.onclick = () => {
        pendingAutoThrowId = null;
        savedOpen = false;
        labKind = b.dataset.kind;
        if (lastLabOrigin) runLabSimulate();
        else renderPanel();
      };
    }
    const simBtn = panel.querySelector("#fl-sim-btn");
    if (simBtn) simBtn.onclick = () => runLabSimulate();
    const snapBtn = panel.querySelector("#fl-snap-btn");
    if (snapBtn) {
      snapBtn.onclick = () => {
        const eye = onGetPlayerEye?.();
        if (eye) {
          onTeleportCamera?.(eye);
          runLabSimulate(eye);
        }
      };
    }
    const clearBtn = panel.querySelector("#fl-clear-btn");
    if (clearBtn) clearBtn.onclick = clearPreview;
    const saveForm = panel.querySelector("#fl-save-form");
    if (saveForm) {
      saveForm.onsubmit = (e) => {
        e.preventDefault();
        const inp = panel.querySelector("#fl-save-name");
        if (inp?.value.trim()) saveCurrentThrow(inp.value);
      };
    }
    for (const b of panel.querySelectorAll("[data-load]")) {
      b.onclick = () => {
        const it = savedThrows.find((x) => x.id === b.dataset.load);
        if (!it) return;
        teleportToSaved(it);
        panel.querySelector("#fl-sim-btn")?.focus({ preventScroll: true });
        const drawer = panel.closest(".drawer-body");
        if (drawer) drawer.scrollTop = 0;
      };
    }
    for (const b of panel.querySelectorAll("[data-del]")) {
      b.onclick = () => deleteSavedThrow(b.dataset.del);
    }
    if (focused?.id === "fl-sim-btn" || focused?.id === "fl-clear-btn") {
      (panel.querySelector("#" + focused.id) || simBtn)?.focus({ preventScroll: true });
    } else if (focused?.id === "fl-saved-toggle" || focused?.dataset.del || focused?.id === "fl-saved-retry") {
      savedToggle?.focus({ preventScroll: true });
    } else if (focused?.dataset.kind) {
      panel.querySelector(`[data-kind="${labKind}"]`)?.focus({ preventScroll: true });
    }
  }

  async function setRound(R, opts = {}) {
    if (!R) return;
    roundToken += 1;
    resetPreview();
    currentMap = R.map || currentMap;
    currentMatchId = R.match_id || null;
    currentRound = R.round ?? -1;
    pendingAutoThrowId = opts?.autoThrowId || null;
    savedThrows = [];
    savedAccess = "loading";
    gradedFlashes = [];
    selectedFlashIdx = -1;
    improvingIdx = -1;
    improveNoteByIdx.clear();
    clear3d();
    syncButton();
    if (currentMap) loadSavedThrows();
    if (!currentMatchId || currentRound < 0) return;

    const seq = ++flashFetchSeq;
    loadingFlashes = true;
    if (open) renderPanel();
    flashFetchPromise = (async () => {
      try {
        const res = await coachFetch(`/api/replays/${currentMatchId}/rounds/${currentRound}/flashes`);
        if (!res.ok || seq !== flashFetchSeq) return;
        const d = await res.json();
        if (seq !== flashFetchSeq) return;
        gradedFlashes = Array.isArray(d.flashes) ? d.flashes : [];
      } catch {
        if (seq === flashFetchSeq) gradedFlashes = [];
      } finally {
        if (seq === flashFetchSeq) {
          loadingFlashes = false;
          syncButton();
          onFlashesLoaded?.(gradedFlashes);
          if (open) renderPanel();
        }
      }
    })();
    await flashFetchPromise;
  }

  function toggle(force, tab) {
    if (!currentMap || disposed) return false;
    open = force !== undefined ? !!force : !open;
    const hasReplay = Boolean(currentMatchId && currentRound >= 0);
    if (tab) activeTab = hasReplay ? tab : "lab";
    else if (!hasReplay) activeTab = "lab";
    if (!open || (previewPending && activeTab !== "lab")) {
      resetPreview();
      clear3d();
    }
    syncButton();
    onToggleOpen?.(open);
    if (open) renderPanel();
    return open;
  }

  function resetPreview() {
    simSeq += 1;
    previewPending = false;
    savedOpen = false;
    lineupName = "";
    lastLabOrigin = null;
    lastLabResult = null;
    anchorShots = null;
    labError = "";
  }

  function clearPreview() {
    resetPreview();
    clear3d();
    if (open) renderPanel();
  }

  function dispose() {
    disposed = true;
    roundToken += 1;
    simSeq += 1;
    flashFetchSeq += 1;
    open = false;
    clear3d();
    group.traverse((o) => {
      o.geometry?.dispose?.();
      for (const m of [o.material].flat()) m?.dispose?.();
    });
    scene.remove(group);
  }

  if (btnToggle) btnToggle.onclick = () => toggle();
  syncButton();

  return {
    setRound,
    toggle,
    clear3d,
    dispose,
    tick,
    openBestComparison,
    runLabSimulate,
    clearPreview,
    get isOpen() { return open; },
    get isInspecting() { return inspecting; },
    get tab() { return activeTab; },
    get flashes() { return gradedFlashes; },
  };
}
