import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import {
  analyzeCoachMatch,
  getCoachMatch,
  getCoachMatchReplay,
  simulateFlashThrow,
} from './coachApi';
import { createDirectionalAudio } from './coachAudio';
import { cameraToUnrealAngles, fromViewPos, loadValorantScene, toViewPos } from './valorantSceneLoader';

const MAX_TRACERS = 24;
const MAX_SMOKES = 16;
const MAX_FLASH_ORBS = 8;
const EYE_HEIGHT_CM = 76; // track z is capsule centre; camera eye sits 76 cm above it
const MAX_TRACK_AGE_MS = 600;

const SMOKE_COLORS = {
  Omen: 0x6d4aff,
  Clove: 0xd946ef,
  Astra: 0x8b5cf6,
  Brimstone: 0xd97706,
  Viper: 0x10b981,
  Harbor: 0x06b6d4,
  Jett: 0x94a3b8,
};

function disposeGroup(group) {
  if (!group) return;
  group.traverse((obj) => {
    obj.geometry?.dispose();
    for (const mat of [obj.material].flat()) {
      mat?.map?.dispose();
      mat?.dispose();
    }
  });
}

function sampleAtTime(samples, targetMs, maxAgeMs = MAX_TRACK_AGE_MS) {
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

// First index i in sorted event array with arr[i].t >= minTime.
function lowerBoundEvent(arr, minTime) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((arr[mid].t || 0) < minTime) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function writeUnrealDir(yawDeg, pitchDeg, outVec) {
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const cp = Math.cos(pitch);
  return outVec.set(Math.cos(yaw) * cp, Math.sin(pitch), Math.sin(yaw) * cp).normalize();
}

function drawMinimap(canvas, { players, activeTracks, absMs, povPuuid, smokes, flashes }) {
  if (!canvas || !activeTracks) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = 'rgba(13, 17, 23, 0.85)';
  ctx.fillRect(0, 0, w, h);

  const pts = [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const [pid, samples] of Object.entries(activeTracks)) {
    const s = sampleAtTime(samples, absMs, MAX_TRACK_AGE_MS);
    if (!s) continue;
    pts.push({ pid, x: s[1], y: s[2], yaw: s[4] || 0 });
    if (s[1] < minX) minX = s[1];
    if (s[1] > maxX) maxX = s[1];
    if (s[2] < minY) minY = s[2];
    if (s[2] > maxY) maxY = s[2];
  }
  if (!pts.length) return;

  const pad = 1600;
  minX -= pad;
  maxX += pad;
  minY -= pad;
  maxY += pad;
  const span = Math.max(maxX - minX, maxY - minY, 4000);
  const toCanvas = (x, y) => [
    10 + ((x - minX) / span) * (w - 20),
    10 + ((y - minY) / span) * (h - 20),
  ];

  for (const u of smokes) {
    if (absMs < u.t || absMs > u.end) continue;
    const [cx, cy] = toCanvas(u.x, u.y);
    const r = Math.max(5, ((u.radius || 450) / span) * (w - 20));
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(139, 92, 246, 0.36)';
    ctx.fill();
  }

  for (const fl of flashes) {
    const pop = fl.pop;
    if (!pop || absMs < pop[0] - 200 || absMs > pop[0] + 650) continue;
    const [fx, fy] = toCanvas(pop[1], pop[2]);
    ctx.beginPath();
    ctx.arc(fx, fy, 5, 0, Math.PI * 2);
    ctx.fillStyle = '#22d3ee';
    ctx.fill();
  }

  for (const p of pts) {
    const [px, py] = toCanvas(p.x, p.y);
    const team = players?.[p.pid]?.team;
    const yawRad = (p.yaw * Math.PI) / 180;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.75)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(px + Math.cos(yawRad) * 9, py + Math.sin(yawRad) * 9);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(px, py, p.pid === povPuuid ? 4.5 : 3.5, 0, Math.PI * 2);
    ctx.fillStyle = team === 'Blue' ? '#38bdf8' : '#f43f5e';
    ctx.fill();
    if (p.pid === povPuuid) {
      ctx.strokeStyle = '#facc15';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }
}

export default function CoachViewer3D({ token, mapMeta, matchId = null, gameId = 'valorant', onBack }) {
  const mountRef = useRef(null);
  const minimapRef = useRef(null);
  const cameraRef = useRef(null);
  const flashGroupRef = useRef(null);
  const replayGroupRef = useRef(null);
  const effectsGroupRef = useRef(null);
  const playerMeshesRef = useRef(new Map());
  const smokePoolRef = useRef([]);
  const flashOrbPoolRef = useRef([]);
  const tracerLineRef = useRef(null);
  const audioRef = useRef(null);
  const tokenRef = useRef(token);
  tokenRef.current = token;

  // High-frequency playback state lives in refs so the single rAF tick loop runs at 60-144 FPS
  // with zero React re-renders per frame; UI slider + HUD sync at ~10 Hz.
  const playTimeRef = useRef(0);
  const playingRef = useRef(false);
  const lastAudioMsRef = useRef(-1);
  const lastUiSyncRef = useRef(0);
  const sceneStateRef = useRef({});

  const [status, setStatus] = useState('Initializing 3D viewport…');
  const [error, setError] = useState('');
  const [simulating, setSimulating] = useState(false);
  const [flashResult, setFlashResult] = useState(null);

  const [replay, setReplay] = useState(null);
  const [matchRecord, setMatchRecord] = useState(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [roundIndex, setRoundIndex] = useState(0);
  const [uiPlayTimeMs, setUiPlayTimeMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [cameraMode, setCameraMode] = useState('free'); // 'free' | 'pov'
  const [povPuuid, setPovPuuid] = useState('');
  const [audioMuted, setAudioMuted] = useState(false);
  const [activeClip, setActiveClip] = useState(null);
  const [inspectorTab, setInspectorTab] = useState('watch');
  const [hud, setHud] = useState({ speedMs: 0, weapon: '', kills: [] });

  playingRef.current = playing;

  const rounds = useMemo(() => {
    if (!replay) return [];
    return Array.isArray(replay.rounds) && replay.rounds.length ? replay.rounds : [{ round: 1, start: 0 }];
  }, [replay]);

  const maxTrackMs = useMemo(() => {
    let last = 0;
    const allTracks = replay?.tracks || {};
    for (const samples of Object.values(allTracks)) {
      if (Array.isArray(samples) && samples.length) {
        const t = Number(samples[samples.length - 1][0] || 0);
        if (t > last) last = t;
      }
    }
    return last;
  }, [replay]);

  const currentRound = useMemo(
    () => rounds[roundIndex] || { round: 1, start: 0 },
    [rounds, roundIndex],
  );
  const roundStartMs = Number(currentRound.start ?? 0);
  const roundDurationMs = useMemo(() => {
    const nextRound = rounds[roundIndex + 1];
    if (nextRound && Number.isFinite(Number(nextRound.start)) && Number(nextRound.start) > roundStartMs) {
      return Math.max(10000, Math.min(300000, Number(nextRound.start) - roundStartMs));
    }
    if (maxTrackMs > roundStartMs) {
      return Math.max(10000, Math.min(300000, maxTrackMs - roundStartMs + 2000));
    }
    return 240000;
  }, [rounds, roundIndex, roundStartMs, maxTrackMs]);

  const activeTracks = useMemo(() => {
    if (!replay) return null;
    if (currentRound?.tracks && typeof currentRound.tracks === 'object') return currentRound.tracks;
    return replay.tracks && typeof replay.tracks === 'object' ? replay.tracks : null;
  }, [replay, currentRound]);

  const smokesList = useMemo(
    () => (Array.isArray(replay?.utility) ? replay.utility.filter((u) => u && u.kind === 'smoke') : []),
    [replay],
  );
  const shotsList = useMemo(
    () => (Array.isArray(replay?.shots) ? [...replay.shots].sort((a, b) => (a.t || 0) - (b.t || 0)) : []),
    [replay],
  );
  const flashesList = useMemo(() => (Array.isArray(replay?.flashes) ? replay.flashes : []), [replay]);
  const killsList = useMemo(
    () => (Array.isArray(replay?.damage) ? replay.damage.filter((d) => d && d.killed) : []),
    [replay],
  );

  // Keep latest derived replay data accessible inside the single rAF loop without restarting WebGL.
  sceneStateRef.current = {
    replay,
    activeTracks,
    currentRound,
    roundStartMs,
    roundDurationMs,
    activeClip,
    cameraMode,
    povPuuid,
    smokesList,
    shotsList,
    flashesList,
    killsList,
  };

  useEffect(() => {
    const audio = createDirectionalAudio();
    audioRef.current = audio;
    return () => {
      audio.dispose();
      audioRef.current = null;
    };
  }, []);

  useEffect(() => {
    audioRef.current?.setMuted(audioMuted);
  }, [audioMuted]);

  // Single WebGL + playback rAF loop (zero per-frame allocations, 10 Hz throttled React HUD).
  useEffect(() => {
    if (!mountRef.current || !mapMeta) return undefined;
    let cancelled = false;
    const abortController = new AbortController();
    const container = mountRef.current;

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(container.clientWidth || 960, container.clientHeight || 540);
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(74, (container.clientWidth || 960) / (container.clientHeight || 540), 0.1, 2000);
    camera.position.set(0, 12, 20);
    cameraRef.current = camera;

    const hemi = new THREE.HemisphereLight(0xc9deff, 0x3e4856, 1.25);
    scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xfff3dc, 2.2);
    scene.add(sun);
    scene.add(sun.target);

    const flashGroup = new THREE.Group();
    scene.add(flashGroup);
    flashGroupRef.current = flashGroup;

    const replayGroup = new THREE.Group();
    scene.add(replayGroup);
    replayGroupRef.current = replayGroup;
    const playerMeshes = playerMeshesRef.current;

    const effectsGroup = new THREE.Group();
    scene.add(effectsGroup);
    effectsGroupRef.current = effectsGroup;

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
      effectsGroup.add(m);
      smokePool.push(m);
    }
    smokePoolRef.current = smokePool;

    const orbGeo = new THREE.SphereGeometry(0.28, 12, 10);
    const flashPool = [];
    for (let i = 0; i < MAX_FLASH_ORBS; i++) {
      const mat = new THREE.MeshBasicMaterial({ color: 0x22d3ee });
      const m = new THREE.Mesh(orbGeo, mat);
      m.visible = false;
      effectsGroup.add(m);
      flashPool.push(m);
    }
    flashOrbPoolRef.current = flashPool;

    const tracerPositions = new Float32Array(MAX_TRACERS * 6);
    const tracerGeo = new THREE.BufferGeometry();
    tracerGeo.setAttribute('position', new THREE.BufferAttribute(tracerPositions, 3));
    tracerGeo.setDrawRange(0, 0);
    const tracerMat = new THREE.LineBasicMaterial({ color: 0xfde047 });
    const tracerLines = new THREE.LineSegments(tracerGeo, tracerMat);
    tracerLines.frustumCulled = false;
    effectsGroup.add(tracerLines);
    tracerLineRef.current = tracerLines;

    let yaw = 0;
    let pitch = -0.35;
    const keys = new Set();
    let dragging = false;
    let lastX = 0;
    let lastY = 0;

    const onPointerDown = (e) => {
      if (e.button !== 0 || sceneStateRef.current.cameraMode === 'pov') return;
      dragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
    };
    const onPointerMove = (e) => {
      if (!dragging || sceneStateRef.current.cameraMode === 'pov') return;
      yaw -= (e.clientX - lastX) * 0.004;
      pitch = Math.max(-Math.PI / 2 + 0.02, Math.min(Math.PI / 2 - 0.02, pitch - (e.clientY - lastY) * 0.004));
      lastX = e.clientX;
      lastY = e.clientY;
    };
    const onPointerUp = () => {
      dragging = false;
    };
    const onKeyDown = (e) => {
      if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
      keys.add(e.code);
    };
    const onKeyUp = (e) => keys.delete(e.code);
    const onResize = () => {
      const w = container.clientWidth || 960;
      const h = container.clientHeight || 540;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };

    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('resize', onResize);

    let mapGroup = null;
    loadValorantScene({
      getToken: () => tokenRef.current,
      mapMeta,
      scene,
      renderer,
      sun,
      signal: abortController.signal,
      isCancelled: () => cancelled,
      onStatus: (msg) => {
        if (!cancelled) setStatus(msg);
      },
    })
      .then((loaded) => {
        if (cancelled || !loaded) return;
        mapGroup = loaded.group;
        // Do not override camera if user is already in 1st-person POV mode.
        if (sceneStateRef.current.cameraMode !== 'pov') {
          camera.position.copy(loaded.center).add(new THREE.Vector3(0, 14, 18));
          camera.lookAt(loaded.center);
          const dir = new THREE.Vector3();
          camera.getWorldDirection(dir);
          yaw = Math.atan2(-dir.x, -dir.z);
          pitch = Math.asin(Math.max(-1, Math.min(1, dir.y)));
        }
      })
      .catch((err) => {
        if (!cancelled && err?.name !== 'AbortError') {
          setError(err.message || 'Failed to load 3D map scene');
        }
      });

    // Reusable scratch vectors for zero per-frame allocations inside tick().
    let animId = 0;
    let prev = performance.now();
    const euler = new THREE.Euler(0, 0, 0, 'YXZ');
    const fwd = new THREE.Vector3();
    const right = new THREE.Vector3();
    const tmpDir = new THREE.Vector3();

    const tick = (now) => {
      animId = requestAnimationFrame(tick);
      const dtMs = Math.min(50, Math.max(0, now - prev));
      const dt = dtMs / 1000;
      prev = now;

      const st = sceneStateRef.current;

      // 1. Advance replay clock inside ref (no 60 Hz React setState!).
      if (playingRef.current && st.replay) {
        const clipEndRel = st.activeClip ? Math.max(0, st.activeClip.clip_end_ms - st.roundStartMs) : st.roundDurationMs;
        const limit = Math.min(st.roundDurationMs, clipEndRel);
        const next = playTimeRef.current + dtMs;
        if (next >= limit) {
          playTimeRef.current = limit;
          playingRef.current = false;
          setPlaying(false);
          setUiPlayTimeMs(Math.round(limit));
        } else {
          playTimeRef.current = next;
        }
      }

      // 2. Update 3D players, POV camera, pooled smokes/flashes/tracers, and directional audio.
      if (st.activeTracks) {
        const absMs = st.currentRound?.tracks ? playTimeRef.current : st.roundStartMs + playTimeRef.current;
        let povSample = null;

        playerMeshes.forEach((rig, pid) => {
          const sample = sampleAtTime(st.activeTracks[pid], absMs, MAX_TRACK_AGE_MS);
          if (!sample) {
            rig.visible = false;
            return;
          }
          if (pid === st.povPuuid) povSample = sample;
          rig.visible = !(st.cameraMode === 'pov' && pid === st.povPuuid);
          // Track z is capsule center; position rig directly at (x, z, y) in metres.
          rig.position.set(sample[1] * 0.01, sample[3] * 0.01, sample[2] * 0.01);
          writeUnrealDir(sample[4] || 0, 0, tmpDir);
          rig.lookAt(rig.position.x + tmpDir.x, rig.position.y, rig.position.z + tmpDir.z);
        });

        if (st.cameraMode === 'pov' && povSample) {
          // Eye height is +76 cm above track capsule center.
          camera.position.set(povSample[1] * 0.01, (povSample[3] + EYE_HEIGHT_CM) * 0.01, povSample[2] * 0.01);
          writeUnrealDir(povSample[4] || 0, povSample[5] || 0, tmpDir);
          camera.lookAt(camera.position.x + tmpDir.x, camera.position.y + tmpDir.y, camera.position.z + tmpDir.z);
        }

        // Pooled 3D smokes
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

        // Pooled flash orbs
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

        // Binary-searched pooled gunshot tracers (last 140 ms)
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

        // Directional audio cues
        const prevMs = lastAudioMsRef.current;
        if (playingRef.current && prevMs >= 0 && absMs > prevMs && absMs - prevMs < 250 && audioRef.current) {
          const listenerPos = povSample ? [povSample[1], povSample[2], povSample[3]] : null;
          const listenerYaw = povSample ? povSample[4] || 0 : 0;
          const audioShotIdx = lowerBoundEvent(st.shotsList, prevMs + 0.001);
          if (audioShotIdx < st.shotsList.length && st.shotsList[audioShotIdx].t <= absMs) {
            const s = st.shotsList[audioShotIdx];
            audioRef.current.playShot(listenerPos, listenerYaw, [s.x, s.y, s.z]);
          }
          for (const fl of st.flashesList) {
            const pop = fl.pop;
            if (pop && pop[0] > prevMs && pop[0] <= absMs) {
              audioRef.current.playFlashPop(listenerPos, listenerYaw, [pop[1], pop[2], pop[3]]);
            }
          }
          for (const k of st.killsList) {
            if (k.t > prevMs && k.t <= absMs && (k.puuid === st.povPuuid || k.victim === st.povPuuid)) {
              audioRef.current.playKill(String(k.part || '').toLowerCase() === 'head');
            }
          }
        }
        lastAudioMsRef.current = absMs;

        // 3. Throttled ~10 Hz UI + minimap sync
        if (now - lastUiSyncRef.current >= 100) {
          lastUiSyncRef.current = now;
          if (playingRef.current) setUiPlayTimeMs(Math.round(playTimeRef.current));

          drawMinimap(minimapRef.current, {
            players: st.replay?.players,
            activeTracks: st.activeTracks,
            absMs,
            povPuuid: st.povPuuid,
            smokes: st.smokesList,
            flashes: st.flashesList,
          });

          // Binary search backwards from absMs for POV player's recent weapon
          let weapon = '';
          const wEnd = lowerBoundEvent(st.shotsList, absMs + 1);
          for (let i = wEnd - 1; i >= 0; i--) {
            const s = st.shotsList[i];
            if (absMs - s.t > 8000) break;
            if (s.puuid === st.povPuuid) {
              weapon = s.weapon || '';
              break;
            }
          }

          const recentKills = st.killsList
            .filter((k) => k.t <= absMs && absMs - k.t < 5000)
            .slice(-4)
            .map((k) => ({
              id: `${k.t}-${k.victim}`,
              killer: st.replay?.players?.[k.puuid]?.agent || st.replay?.players?.[k.puuid]?.name || '?',
              victim: st.replay?.players?.[k.victim]?.agent || st.replay?.players?.[k.victim]?.name || '?',
              hs: String(k.part || '').toLowerCase() === 'head',
            }));

          const nextSpeed = povSample ? Number(((povSample[6] || 0) / 100).toFixed(1)) : 0;
          setHud((prevHud) => {
            if (
              prevHud.speedMs === nextSpeed &&
              prevHud.weapon === weapon &&
              prevHud.kills.length === recentKills.length &&
              prevHud.kills.every((k, i) => k.id === recentKills[i].id)
            ) {
              return prevHud;
            }
            return { speedMs: nextSpeed, weapon, kills: recentKills };
          });
        }
      }

      if (st.cameraMode !== 'pov') {
        euler.set(pitch, yaw, 0, 'YXZ');
        camera.quaternion.setFromEuler(euler);

        const speed = (keys.has('ShiftLeft') || keys.has('ShiftRight') ? 22 : 9) * dt;
        camera.getWorldDirection(fwd);
        right.crossVectors(fwd, camera.up).normalize();
        if (keys.has('KeyW')) camera.position.addScaledVector(fwd, speed);
        if (keys.has('KeyS')) camera.position.addScaledVector(fwd, -speed);
        if (keys.has('KeyD')) camera.position.addScaledVector(right, speed);
        if (keys.has('KeyA')) camera.position.addScaledVector(right, -speed);
        if (keys.has('KeyE') || keys.has('Space')) camera.position.y += speed;
        if (keys.has('KeyQ') || keys.has('ControlLeft')) camera.position.y -= speed;
      }

      renderer.render(scene, camera);
    };
    animId = requestAnimationFrame(tick);

    return () => {
      cancelled = true;
      abortController.abort();
      cancelAnimationFrame(animId);
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('resize', onResize);
      disposeGroup(mapGroup);
      disposeGroup(flashGroup);
      disposeGroup(replayGroup);
      disposeGroup(effectsGroup);
      playerMeshes.clear();
      smokePoolRef.current = [];
      flashOrbPoolRef.current = [];
      tracerLineRef.current = null;
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
  }, [mapMeta]);

  // Load match replay + match metadata (fights & utility grades) if opened for a specific match.
  useEffect(() => {
    if (!matchId) {
      setReplay(null);
      setMatchRecord(null);
      return undefined;
    }
    let cancelled = false;
    Promise.all([
      getCoachMatchReplay(tokenRef.current, matchId, gameId),
      getCoachMatch(tokenRef.current, matchId, gameId).catch(() => null),
    ])
      .then(([doc, rec]) => {
        if (cancelled) return;
        setReplay(doc);
        setMatchRecord(rec);
        setRoundIndex(0);
        playTimeRef.current = 0;
        setUiPlayTimeMs(0);
        const preferred =
          rec?.study_summary_json?.focus_puuid ||
          Object.keys(doc?.players || {}).find((pid) => doc.players[pid]?.tracked) ||
          Object.keys(doc?.tracks || {})[0] ||
          '';
        if (preferred) {
          setPovPuuid(preferred);
          setCameraMode('pov');
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err.message || 'Replay not available');
      });
    return () => {
      cancelled = true;
    };
  }, [matchId, gameId]);

  // Build reusable player capsule + facing cone meshes once per replay/round change.
  useEffect(() => {
    const group = replayGroupRef.current;
    if (!group) return;
    disposeGroup(group);
    group.clear();
    playerMeshesRef.current.clear();
    if (!activeTracks) return;

    const capsuleGeo = new THREE.CapsuleGeometry(0.32, 1.1, 4, 8);
    const coneGeo = new THREE.ConeGeometry(0.18, 0.5, 8);
    coneGeo.rotateX(Math.PI / 2);
    coneGeo.translate(0, 0.45, 0.55);

    const teamMats = {
      Blue: new THREE.MeshLambertMaterial({ color: 0x38bdf8 }),
      Red: new THREE.MeshLambertMaterial({ color: 0xf43f5e }),
      Other: new THREE.MeshLambertMaterial({ color: 0xa3a3a3 }),
    };
    const coneMat = new THREE.MeshBasicMaterial({ color: 0xfef08a });
    const players = replay?.players || {};
    const firstTeam = Object.values(players)[0]?.team;

    Object.keys(activeTracks).forEach((pid, idx) => {
      const team = players[pid]?.team;
      let mat = teamMats.Other;
      if (team === 'Blue' || team === 'CT' || (team && team === firstTeam)) mat = teamMats.Blue;
      else if (team) mat = teamMats.Red;
      else mat = idx % 2 === 0 ? teamMats.Blue : teamMats.Red;

      const rig = new THREE.Group();
      rig.name = pid;
      rig.add(new THREE.Mesh(capsuleGeo, mat));
      rig.add(new THREE.Mesh(coneGeo, coneMat));
      rig.visible = false;
      group.add(rig);
      playerMeshesRef.current.set(pid, rig);
    });
  }, [replay, activeTracks]);

  function seekTo(ms) {
    playTimeRef.current = ms;
    lastAudioMsRef.current = -1;
    lastUiSyncRef.current = 0;
    setUiPlayTimeMs(Math.round(ms));
  }

  function handleTogglePlay() {
    if (!playing) {
      const clipStartRel = activeClip ? Math.max(0, activeClip.clip_start_ms - roundStartMs) : 0;
      const clipEndRel = activeClip ? Math.max(0, activeClip.clip_end_ms - roundStartMs) : roundDurationMs;
      const limit = Math.min(roundDurationMs, clipEndRel);
      if (playTimeRef.current >= limit - 50) {
        seekTo(clipStartRel);
      }
      playingRef.current = true;
      setPlaying(true);
    } else {
      playingRef.current = false;
      setPlaying(false);
    }
  }

  async function handleAnalyzeMatch() {
    if (!matchId) return;
    setAnalyzing(true);
    setError('');
    try {
      await analyzeCoachMatch(tokenRef.current, matchId, gameId);
      const updated = await getCoachMatch(tokenRef.current, matchId, gameId);
      setMatchRecord(updated);
    } catch (err) {
      setError(err.message || 'Analysis failed');
    } finally {
      setAnalyzing(false);
    }
  }

  function jumpToFight(fight) {
    const metrics = fight.metrics_json || {};
    const targetRound = Number(fight.round_num ?? 0);
    const rStart = Number(rounds[targetRound]?.start ?? 0);
    const clipStart = Number(metrics.clip_start_ms ?? Math.max(rStart, fight.t_ms - 4000));
    const clipEnd = Number(metrics.clip_end_ms ?? fight.t_ms + 1800);
    setRoundIndex(targetRound);
    setActiveClip({ ...fight, clip_start_ms: clipStart, clip_end_ms: clipEnd });
    seekTo(Math.max(0, clipStart - rStart));
    setCameraMode('pov');
    playingRef.current = true;
    setPlaying(true);
  }

  async function handleSimulateFlash(kind) {
    if (!cameraRef.current || !mapMeta) return;
    setSimulating(true);
    setError('');
    try {
      const originCm = fromViewPos(cameraRef.current.position);
      const { yawDeg, pitchDeg } = cameraToUnrealAngles(cameraRef.current);
      const res = await simulateFlashThrow(tokenRef.current, {
        game_id: mapMeta.game_id,
        map_id: mapMeta.map_id,
        version_sha256: mapMeta.version_sha256,
        origin_cm: originCm,
        yaw_deg: yawDeg,
        pitch_deg: pitchDeg,
        kind,
      });
      setFlashResult(res);

      const group = flashGroupRef.current;
      if (group) {
        disposeGroup(group);
        group.clear();

        const pts = (res.path || []).map((p) => toViewPos(p[1], p[2], p[3]));
        if (pts.length >= 2) {
          const lineGeo = new THREE.BufferGeometry().setFromPoints(pts);
          const lineMat = new THREE.LineBasicMaterial({ color: kind === 'overhand' ? 0xf59e0b : 0x38bdf8 });
          group.add(new THREE.Line(lineGeo, lineMat));
        }

        const bounceGeo = new THREE.SphereGeometry(0.18, 12, 8);
        const bounceMat = new THREE.MeshBasicMaterial({ color: 0xfacc15 });
        for (const b of res.bounces || []) {
          const m = new THREE.Mesh(bounceGeo, bounceMat);
          m.position.copy(toViewPos(b[1], b[2], b[3]));
          group.add(m);
        }

        if (res.pop && res.pop.length >= 4) {
          const popMesh = new THREE.Mesh(
            new THREE.SphereGeometry(0.35, 16, 12),
            new THREE.MeshBasicMaterial({ color: 0x22d3ee }),
          );
          popMesh.position.copy(toViewPos(res.pop[1], res.pop[2], res.pop[3]));
          group.add(popMesh);
        }

        const dotGeo = new THREE.SphereGeometry(0.24, 8, 6);
        const popMat = new THREE.MeshBasicMaterial({ color: 0x22c55e });
        const dodgeMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b });
        for (const [x, y, z, dw] of res.coverage || []) {
          const dot = new THREE.Mesh(dotGeo, dw <= 250 ? popMat : dodgeMat);
          dot.position.copy(toViewPos(x, y, z));
          group.add(dot);
        }
      }
    } catch (err) {
      setError(err.message || 'Flash simulation failed');
    } finally {
      setSimulating(false);
    }
  }

  const fights = matchRecord?.fights || [];
  const grades = matchRecord?.utility_grades || [];

  return (
    <section className="coach-viewer-wrap">
      <div className="coach-viewer-toolbar">
        <button type="button" className="coach-btn" onClick={onBack}>
          ← Back
        </button>
        <strong>
          {mapMeta?.display_name || 'Map'}
          {matchId ? ` · Match ${matchId.slice(0, 8)}` : ' · 3D Flash Lab'}
        </strong>
        <div className="coach-viewer-actions">
          {replay && (
            <>
              <button
                type="button"
                className={cameraMode === 'pov' ? 'coach-btn coach-btn-accent' : 'coach-btn'}
                onClick={() => setCameraMode((m) => (m === 'pov' ? 'free' : 'pov'))}
              >
                {cameraMode === 'pov' ? 'Game View (POV)' : 'Analysis View (Free)'}
              </button>
              <select
                aria-label="POV Player"
                value={povPuuid}
                onChange={(e) => setPovPuuid(e.target.value)}
              >
                {Object.entries(replay.players || {}).map(([pid, info]) => (
                  <option key={pid} value={pid}>
                    {info.agent || '?'} · {info.name || pid.slice(0, 6)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="coach-btn"
                onClick={() => setAudioMuted((m) => !m)}
              >
                {audioMuted ? 'Audio Off' : '3D Audio On'}
              </button>
            </>
          )}
          <button
            type="button"
            className="coach-btn coach-btn-accent"
            disabled={simulating}
            onClick={() => handleSimulateFlash('overhand')}
          >
            {simulating ? 'Simulating…' : 'Left-click Flash'}
          </button>
          <button
            type="button"
            className="coach-btn"
            disabled={simulating}
            onClick={() => handleSimulateFlash('underhand')}
          >
            Right-click Pop
          </button>
        </div>
      </div>

      <div className={matchId ? 'coach-study-layout' : ''}>
        <div className="coach-viewer-stage">
          <div ref={mountRef} className="coach-viewer-canvas" />
          {status && <div className="coach-viewer-banner">{status}</div>}
          {error && <div className="coach-viewer-banner coach-viewer-error">{error}</div>}

          {cameraMode === 'pov' && replay && (
            <>
              <div className="coach-crosshair" aria-hidden="true" />
              <div className={hud.speedMs > 1.35 ? 'coach-speed-pill is-moving' : 'coach-speed-pill'}>
                {hud.speedMs > 1.35 ? `MOVING ${hud.speedMs.toFixed(1)} m/s` : `STOPPED ${hud.speedMs.toFixed(1)} m/s`}
                {hud.weapon ? ` · ${hud.weapon}` : ''}
              </div>
            </>
          )}

          {hud.kills.length > 0 && (
            <div className="coach-killfeed">
              {hud.kills.map((k) => (
                <div key={k.id} className="coach-killfeed-row">
                  <span>{k.killer}</span> → <span>{k.victim}</span>
                  {k.hs && <strong className="coach-hs-tag">HS</strong>}
                </div>
              ))}
            </div>
          )}

          {replay && (
            <canvas ref={minimapRef} width={150} height={150} className="coach-minimap" />
          )}

          {cameraMode !== 'pov' && (
            <div className="coach-viewer-help">Drag to look · WASD move · Q/E down/up · Shift fast</div>
          )}

          {flashResult && (
            <div className="coach-flash-card">
              <div className="coach-flash-title">
                {flashResult.kind === 'overhand' ? 'Overhand' : 'Underhand'} · Fuse {flashResult.fuse_s?.toFixed(2)}s ·{' '}
                {(flashResult.bounces || []).length} bounce(s)
              </div>
              <p>{flashResult.verdict}</p>
            </div>
          )}
        </div>

        {matchId && (
          <aside className="coach-study-sidebar">
            <div className="coach-study-sidebar-head">
              <h3>Fight Study</h3>
              <button
                type="button"
                className="coach-btn coach-btn-accent"
                disabled={analyzing}
                onClick={handleAnalyzeMatch}
              >
                {analyzing ? 'Analyzing…' : fights.length ? 'Re-analyze' : 'Analyze Match'}
              </button>
            </div>

            {activeClip && (
              <div className="coach-inspector">
                <div className="coach-inspector-tabs">
                  {['watch', 'aim', 'movement', 'utility'].map((t) => (
                    <button
                      key={t}
                      type="button"
                      className={inspectorTab === t ? 'coach-tab-sm is-active' : 'coach-tab-sm'}
                      onClick={() => setInspectorTab(t)}
                    >
                      {t}
                    </button>
                  ))}
                </div>
                <div className="coach-inspector-body">
                  {inspectorTab === 'watch' && (
                    <p>
                      <strong>R{activeClip.round_num + 1}</strong> · {activeClip.category.toUpperCase()} vs{' '}
                      {activeClip.metrics_json?.opponent_agent || activeClip.metrics_json?.opponent_name}
                      {activeClip.metrics_json?.distance_m != null ? ` (${activeClip.metrics_json.distance_m} m)` : ''}
                    </p>
                  )}
                  {inspectorTab === 'aim' && (
                    <p>
                      Weapon: <strong>{activeClip.metrics_json?.weapon || '—'}</strong> · Hit:{' '}
                      <strong>{activeClip.metrics_json?.hit_part || '—'}</strong> · Damage:{' '}
                      <strong>{activeClip.metrics_json?.damage ?? 0}</strong>
                    </p>
                  )}
                  {inspectorTab === 'movement' && (
                    <p>
                      First-shot speed: <strong>{activeClip.metrics_json?.first_shot_speed_ms ?? 0} m/s</strong> · Moving
                      shots: <strong>{activeClip.metrics_json?.moving_shots ?? 0}</strong> /{' '}
                      {activeClip.metrics_json?.total_shots ?? 0}
                    </p>
                  )}
                  {inspectorTab === 'utility' && (
                    <p>
                      Smoke nearby: <strong>{activeClip.metrics_json?.in_smoke ? 'Yes' : 'No'}</strong> · Flash window:{' '}
                      <strong>{activeClip.metrics_json?.had_flash ? 'Yes' : 'No'}</strong>
                    </p>
                  )}
                </div>
              </div>
            )}

            <div className="coach-clip-list">
              {fights.map((f) => (
                <button
                  key={f.fight_id}
                  type="button"
                  className={activeClip?.fight_id === f.fight_id ? 'coach-clip-item is-active' : 'coach-clip-item'}
                  onClick={() => jumpToFight(f)}
                >
                  <div>
                    <strong>R{f.round_num + 1}</strong> · {f.category} vs{' '}
                    {f.metrics_json?.opponent_agent || f.metrics_json?.opponent_name}
                  </div>
                  <div className="coach-meta">
                    {(f.reel_tags || []).join(' · ')}
                  </div>
                </button>
              ))}
              {!fights.length && (
                <p className="coach-muted">Click &ldquo;Analyze Match&rdquo; to extract Fight Study clips &amp; flash grades.</p>
              )}
            </div>

            {grades.length > 0 && (
              <div className="coach-grades-section">
                <h4>Flash Grades ({grades.length})</h4>
                {grades.map((g) => (
                  <div key={g.grade_id} className="coach-grade-row">
                    <span className="coach-grade-badge">{g.grade}</span>
                    <div>
                      <strong>R{g.round_num + 1}</strong> · {g.ability}
                      <div className="coach-meta">{g.better_throw_json?.verdict}</div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </aside>
        )}
      </div>

      {replay && (
        <div className="coach-replay-bar">
          <button type="button" className="coach-btn" onClick={handleTogglePlay}>
            {playing ? 'Pause' : 'Play'}
          </button>
          <label className="coach-inline-field">
            Round
            <select
              value={roundIndex}
              onChange={(e) => {
                setActiveClip(null);
                setRoundIndex(Number(e.target.value));
                seekTo(0);
                playingRef.current = false;
                setPlaying(false);
              }}
            >
              {rounds.map((r, i) => (
                <option key={i} value={i}>
                  R{r.round ?? i + 1}
                </option>
              ))}
            </select>
          </label>
          <input
            type="range"
            min={0}
            max={Math.round(roundDurationMs)}
            step={100}
            value={Math.min(Math.round(roundDurationMs), Math.round(uiPlayTimeMs))}
            onChange={(e) => {
              setActiveClip(null);
              seekTo(Number(e.target.value));
            }}
            style={{ flex: 1 }}
          />
          <span>{(uiPlayTimeMs / 1000).toFixed(1)}s</span>
        </div>
      )}
    </section>
  );
}
