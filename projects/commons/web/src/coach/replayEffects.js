import * as THREE from 'three';

const MAX_TRACERS = 24;
const MAX_SMOKES = 16;
const MAX_FLASH_ORBS = 8;
const MAX_IMPACTS = 16;

const SMOKE_COLORS = {
  Omen: 0x6d4aff,
  Clove: 0xd946ef,
  Astra: 0x8b5cf6,
  Brimstone: 0xd97706,
  Viper: 0x10b981,
  Harbor: 0x06b6d4,
  Jett: 0x94a3b8,
};

export function sampleAtTime(samples, targetMs, maxAgeMs = 600) {
  if (!Array.isArray(samples) || !samples.length) return null;
  if (targetMs < samples[0][0]) return null;
  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (samples[mid][0] <= targetMs) lo = mid;
    else hi = mid - 1;
  }
  if (Number.isFinite(maxAgeMs) && targetMs - samples[lo][0] > maxAgeMs) return null;
  return samples[lo];
}

export function lowerBoundEvent(arr, minTime) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((arr[mid].t || 0) < minTime) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function writeUnrealDir(yawDeg, pitchDeg, outVec) {
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const cp = Math.cos(pitch);
  return outVec.set(Math.cos(yaw) * cp, Math.sin(pitch), Math.sin(yaw) * cp).normalize();
}

/**
 * Pooled 3D combat & ability effects controller (smokes, flash orbs, gunshot tracers,
 * bullet impact markers). Performs zero allocations inside `update`.
 */
export function createReplayEffects(scene) {
  const group = new THREE.Group();
  group.name = 'replay-effects';
  scene.add(group);

  const smokeGeo = new THREE.SphereGeometry(1, 18, 14);
  const smokePool = [];
  for (let i = 0; i < MAX_SMOKES; i++) {
    const mat = new THREE.MeshLambertMaterial({
      color: 0x6d4aff,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    });
    const m = new THREE.Mesh(smokeGeo, mat);
    m.visible = false;
    group.add(m);
    smokePool.push(m);
  }

  const orbGeo = new THREE.SphereGeometry(0.28, 12, 10);
  const flashPool = [];
  for (let i = 0; i < MAX_FLASH_ORBS; i++) {
    const mat = new THREE.MeshBasicMaterial({ color: 0x22d3ee });
    const m = new THREE.Mesh(orbGeo, mat);
    m.visible = false;
    group.add(m);
    flashPool.push(m);
  }

  const impactGeo = new THREE.OctahedronGeometry(0.16, 0);
  const impactPool = [];
  for (let i = 0; i < MAX_IMPACTS; i++) {
    const mat = new THREE.MeshBasicMaterial({ color: 0xf43f5e });
    const m = new THREE.Mesh(impactGeo, mat);
    m.visible = false;
    group.add(m);
    impactPool.push(m);
  }

  const tracerPositions = new Float32Array(MAX_TRACERS * 6);
  const tracerGeo = new THREE.BufferGeometry();
  tracerGeo.setAttribute('position', new THREE.BufferAttribute(tracerPositions, 3));
  tracerGeo.setDrawRange(0, 0);
  const tracerMat = new THREE.LineBasicMaterial({ color: 0xfde047 });
  const tracerLines = new THREE.LineSegments(tracerGeo, tracerMat);
  tracerLines.frustumCulled = false;
  group.add(tracerLines);

  function update(st, absMs, tmpDir) {
    // 1. Pooled 3D smokes
    let smokeIdx = 0;
    for (const u of st.smokesList) {
      if (smokeIdx >= smokePool.length) break;
      if (absMs < u.t || absMs > u.end) continue;
      const m = smokePool[smokeIdx++];
      m.visible = true;
      const rM = (u.radius || 450) * 0.01;
      m.scale.set(rM, rM, rM);
      m.position.set(u.x * 0.01, u.z * 0.01, u.y * 0.01);
      m.material.color.setHex(SMOKE_COLORS[u.agent] || 0x6d4aff);
    }
    for (let i = smokeIdx; i < smokePool.length; i++) smokePool[i].visible = false;

    // 2. Pooled flash orbs
    let orbIdx = 0;
    for (const fl of st.flashesList) {
      if (orbIdx >= flashPool.length) break;
      const pop = fl.pop;
      const endT = pop ? pop[0] + 450 : (fl.t || 0) + 1500;
      if (absMs < (fl.t || 0) || absMs > endT) continue;
      const orb = flashPool[orbIdx++];
      orb.visible = true;
      if (pop && absMs >= pop[0]) {
        orb.position.set(pop[1] * 0.01, pop[3] * 0.01, pop[2] * 0.01);
        orb.scale.setScalar(2.0);
        orb.material.color.setHex(0x22d3ee);
      } else {
        const pt = sampleAtTime(fl.path || [], absMs, Infinity) || [fl.t, fl.x, fl.y, fl.z];
        orb.position.set(pt[1] * 0.01, pt[3] * 0.01, pt[2] * 0.01);
        orb.scale.setScalar(0.8);
        orb.material.color.setHex(0xfacc15);
      }
    }
    for (let i = orbIdx; i < flashPool.length; i++) flashPool[i].visible = false;

    // 3. Binary-searched pooled gunshot tracers (last 140 ms)
    const posAttr = tracerLines.geometry.getAttribute('position');
    const arr = posAttr.array;
    let count = 0;
    const startShotIdx = lowerBoundEvent(st.shotsList, absMs - 140);
    for (let i = startShotIdx; i < st.shotsList.length && count < MAX_TRACERS; i++) {
      const s = st.shotsList[i];
      if (s.t > absMs) break;
      writeUnrealDir(s.view_yaw ?? s.yaw ?? 0, s.view_pitch ?? s.pitch ?? 0, tmpDir);
      const sx = s.x * 0.01;
      const sy = s.z * 0.01;
      const sz = s.y * 0.01;
      const base = count * 6;
      arr[base] = sx;
      arr[base + 1] = sy;
      arr[base + 2] = sz;
      arr[base + 3] = sx + tmpDir.x * 26;
      arr[base + 4] = sy + tmpDir.y * 26;
      arr[base + 5] = sz + tmpDir.z * 26;
      count++;
    }
    posAttr.needsUpdate = true;
    tracerLines.geometry.setDrawRange(0, count * 2);

    // 4. Binary-searched pooled bullet impact markers (last 350 ms)
    let impIdx = 0;
    const damageList = st.damageList || [];
    const startDmgIdx = lowerBoundEvent(damageList, absMs - 350);
    for (let i = startDmgIdx; i < damageList.length && impIdx < impactPool.length; i++) {
      const d = damageList[i];
      if (d.t > absMs) break;
      if (d.x == null || d.y == null || d.z == null) continue;
      const marker = impactPool[impIdx++];
      marker.visible = true;
      marker.position.set(d.x * 0.01, d.z * 0.01, d.y * 0.01);
      const isHead = String(d.part || '').toLowerCase() === 'head';
      marker.scale.setScalar(isHead ? 1.35 : 0.9);
      marker.material.color.setHex(isHead ? 0xfacc15 : 0xf43f5e);
    }
    for (let i = impIdx; i < impactPool.length; i++) impactPool[i].visible = false;
  }

  function dispose() {
    scene.remove(group);
    smokeGeo.dispose();
    orbGeo.dispose();
    impactGeo.dispose();
    tracerGeo.dispose();
    tracerMat.dispose();
    for (const m of smokePool) m.material.dispose();
    for (const m of flashPool) m.material.dispose();
    for (const m of impactPool) m.material.dispose();
  }

  return { update, dispose };
}
