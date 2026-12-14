import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import {
  ArrowLeft,
  Compass,
  Eye,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Sparkles,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  analyzeCoachMatch,
  getCoachMatch,
  getCoachMatchReplay,
  listPlaybooks,
  savePlaybook,
  simulateFlashThrow,
} from './coachApi';
import { createDirectionalAudio } from './coachAudio';
import { createFlashArcs } from './flashArcs';
import FlashLessonPanel from './FlashLessonPanel.jsx';
import {
  createReplayEffects,
  lowerBoundEvent,
  sampleAtTime,
  writeUnrealDir,
} from './replayEffects';
import { cameraToUnrealAngles, fromViewPos, loadValorantScene } from './valorantSceneLoader';

const EYE_HEIGHT_CM = 76;
const MAX_TRACK_AGE_MS = 600;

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

export default function CoachViewer3D({
  token,
  mapMeta,
  matchId = null,
  initialClip = null,
  gameId = 'valorant',
  onBack,
}) {
  const mountRef = useRef(null);
  const minimapRef = useRef(null);
  const cameraRef = useRef(null);
  const replayGroupRef = useRef(null);
  const effectsCtrlRef = useRef(null);
  const flashArcsRef = useRef(null);
  const playerMeshesRef = useRef(new Map());
  const audioRef = useRef(null);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const lastArcsKeyRef = useRef('');

  const playTimeRef = useRef(0);
  const playingRef = useRef(false);
  const speedRef = useRef(1);
  const stageSwipeRef = useRef(null);
  const lastAudioMsRef = useRef(-1);
  const lastUiSyncRef = useRef(0);
  const sceneStateRef = useRef({});

  const [status, setStatus] = useState('Initializing 3D viewport…');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [simulating, setSimulating] = useState(false);
  const [flashResult, setFlashResult] = useState(null);
  const [lastLabThrow, setLastLabThrow] = useState(null);

  const [replay, setReplay] = useState(null);
  const [matchRecord, setMatchRecord] = useState(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [roundIndex, setRoundIndex] = useState(0);
  const [uiPlayTimeMs, setUiPlayTimeMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const [cameraMode, setCameraMode] = useState('free');
  const [povPuuid, setPovPuuid] = useState('');
  const [audioMuted, setAudioMuted] = useState(false);
  const [activeClip, setActiveClip] = useState(null);
  const [activeLessonGrade, setActiveLessonGrade] = useState(null);
  const [inspectorTab, setInspectorTab] = useState('watch');
  const [hud, setHud] = useState({ speedMs: 0, weapon: '', kills: [] });

  playingRef.current = playing;
  speedRef.current = playbackSpeed;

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
  const damageList = useMemo(
    () => (Array.isArray(replay?.damage) ? [...replay.damage].sort((a, b) => (a.t || 0) - (b.t || 0)) : []),
    [replay],
  );
  const flashesList = useMemo(() => (Array.isArray(replay?.flashes) ? replay.flashes : []), [replay]);
  const killsList = useMemo(() => damageList.filter((d) => d && d.killed), [damageList]);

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
    damageList,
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

  // Single WebGL + playback rAF loop delegating effects to replayEffects & flashArcs.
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

    scene.add(new THREE.HemisphereLight(0xc9deff, 0x3e4856, 1.25));
    const sun = new THREE.DirectionalLight(0xfff3dc, 2.2);
    scene.add(sun);
    scene.add(sun.target);

    const replayGroup = new THREE.Group();
    scene.add(replayGroup);
    replayGroupRef.current = replayGroup;
    const playerMeshes = playerMeshesRef.current;

    const effectsCtrl = createReplayEffects(scene);
    effectsCtrlRef.current = effectsCtrl;
    const flashArcs = createFlashArcs(scene);
    flashArcsRef.current = flashArcs;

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
    const onPointerUp = () => { dragging = false; };
    const onKeyDown = (e) => {
      if (e.target && ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(e.target.tagName)) return;
      keys.add(e.code);
    };
    const onKeyUp = (e) => keys.delete(e.code);
    const onWindowBlur = () => {
      dragging = false;
      keys.clear();
    };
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
    window.addEventListener('blur', onWindowBlur);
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
      onStatus: (msg) => { if (!cancelled) setStatus(msg); },
    })
      .then((loaded) => {
        if (cancelled || !loaded) return;
        mapGroup = loaded.group;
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
        if (!cancelled && err?.name !== 'AbortError') setError(err.message || 'Failed to load 3D map scene');
      });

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

      if (playingRef.current && st.replay) {
        const clipEndRel = st.activeClip ? Math.max(0, st.activeClip.clip_end_ms - st.roundStartMs) : st.roundDurationMs;
        const limit = Math.min(st.roundDurationMs, clipEndRel);
        const next = playTimeRef.current + dtMs * speedRef.current;
        if (next >= limit) {
          playTimeRef.current = limit;
          playingRef.current = false;
          setPlaying(false);
          setUiPlayTimeMs(Math.round(limit));
        } else {
          playTimeRef.current = next;
        }
      }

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
          rig.position.set(sample[1] * 0.01, sample[3] * 0.01, sample[2] * 0.01);
          writeUnrealDir(sample[4] || 0, 0, tmpDir);
          rig.lookAt(rig.position.x + tmpDir.x, rig.position.y, rig.position.z + tmpDir.z);
        });

        if (st.cameraMode === 'pov' && povSample) {
          camera.position.set(povSample[1] * 0.01, (povSample[3] + EYE_HEIGHT_CM) * 0.01, povSample[2] * 0.01);
          writeUnrealDir(povSample[4] || 0, povSample[5] || 0, tmpDir);
          camera.lookAt(camera.position.x + tmpDir.x, camera.position.y + tmpDir.y, camera.position.z + tmpDir.z);
        }

        effectsCtrl.update(st, absMs, tmpDir);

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

        // 10 Hz throttled UI + minimap sync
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
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('resize', onResize);
      disposeGroup(mapGroup);
      disposeGroup(replayGroup);
      effectsCtrl.dispose();
      flashArcs.dispose();
      effectsCtrlRef.current = null;
      flashArcsRef.current = null;
      playerMeshes.clear();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
  }, [mapMeta]);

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
        const preferred =
          rec?.study_summary_json?.focus_puuid ||
          Object.keys(doc?.players || {}).find((pid) => doc.players[pid]?.tracked) ||
          Object.keys(doc?.tracks || {})[0] ||
          '';
        if (preferred) {
          setPovPuuid(preferred);
          setCameraMode('pov');
        }
        if (initialClip) {
          const rIdx = Number(initialClip.round_num ?? 0);
          const rStart = Number(doc?.rounds?.[rIdx]?.start ?? 0);
          const metrics = initialClip.metrics_json || {};
          const clipStart = Number(metrics.clip_start_ms ?? Math.max(rStart, initialClip.t_ms - 4000));
          const clipEnd = Number(metrics.clip_end_ms ?? initialClip.t_ms + 1800);
          setRoundIndex(rIdx);
          setActiveClip({ ...initialClip, clip_start_ms: clipStart, clip_end_ms: clipEnd });
          playTimeRef.current = Math.max(0, clipStart - rStart);
          setUiPlayTimeMs(Math.round(playTimeRef.current));
          playingRef.current = true;
          setPlaying(true);
        } else {
          setRoundIndex(0);
          playTimeRef.current = 0;
          setUiPlayTimeMs(0);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err.message || 'Replay not available');
      });
    return () => {
      cancelled = true;
    };
  }, [matchId, gameId, initialClip]);

  // Build reusable player rigs once per replay/round change.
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

  const handleShowLessonArcs = useCallback(({ actual, better, showActual, showBetter }) => {
    const arcs = flashArcsRef.current;
    if (!arcs) return;
    const key = JSON.stringify([actual?.t_ms, better?.yaw_deg, better?.pitch_deg, better?.kind]);
    if (lastArcsKeyRef.current !== key) {
      lastArcsKeyRef.current = key;
      arcs.setActual(actual, 'overhand');
      arcs.setBetter(better);
    }
    arcs.setVisibility({ showActual, showBetter });
  }, []);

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
      if (playTimeRef.current >= limit - 50) seekTo(clipStartRel);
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
    setNotice('');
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
      setLastLabThrow({ origin_cm: originCm, yaw_deg: yawDeg, pitch_deg: pitchDeg, kind, verdict: res.verdict });
      lastArcsKeyRef.current = '';
      flashArcsRef.current?.setActual(res, kind);
      flashArcsRef.current?.setBetter(null);
      flashArcsRef.current?.setVisibility({ showActual: true, showBetter: false });
    } catch (err) {
      setError(err.message || 'Flash simulation failed');
    } finally {
      setSimulating(false);
    }
  }

  async function handleSaveLabThrow(side = 'attack') {
    if (!lastLabThrow || !mapMeta) return;
    setError('');
    setNotice('');
    try {
      const res = await listPlaybooks(tokenRef.current, mapMeta.game_id, mapMeta.map_id);
      const existing = (res.playbooks || []).find((p) => p.map_id === mapMeta.map_id && p.side === side);
      const savedThrows = Array.isArray(existing?.saved_throws_json) ? existing.saved_throws_json : [];
      const entry = {
        label: `Flash Lab ${lastLabThrow.kind} (${Math.round(lastLabThrow.yaw_deg)}° / ${Math.round(lastLabThrow.pitch_deg)}°)`,
        ...lastLabThrow,
        saved_at: new Date().toISOString(),
      };
      await savePlaybook(tokenRef.current, mapMeta.map_id, side, {
        gameId: mapMeta.game_id,
        planJson: existing?.plan_json || {},
        savedThrowsJson: [...savedThrows, entry].slice(-64),
      });
      setNotice(
        savedThrows.length >= 64
          ? `Saved throw to ${mapMeta.display_name} (${side}) playbook (64-throw cap reached; oldest trimmed).`
          : `Saved throw to ${mapMeta.display_name} (${side}) playbook.`,
      );
    } catch (err) {
      setError(err.message || 'Could not save throw');
    }
  }

  const fights = useMemo(() => matchRecord?.fights || [], [matchRecord?.fights]);
  const grades = matchRecord?.utility_grades || [];
  const intelClues = activeClip?.metrics_json?.intel_clues || [];
  const currentClipIdx = activeClip ? fights.findIndex((f) => f.fight_id === activeClip.fight_id) : -1;
  const roundFights = useMemo(
    () => fights.filter((f) => Number(f.round_num ?? 0) === roundIndex),
    [fights, roundIndex],
  );
  const progressPct = roundDurationMs > 0 ? Math.min(100, Math.max(0, (uiPlayTimeMs / roundDurationMs) * 100)) : 0;

  function stepClip(delta) {
    if (!fights.length) return;
    const base = currentClipIdx >= 0 ? currentClipIdx : delta > 0 ? -1 : fights.length;
    const nextIdx = (base + delta + fights.length) % fights.length;
    const target = fights[nextIdx];
    jumpToFight(target);
    setNotice(`Clip ${nextIdx + 1}/${fights.length} · R${target.round_num + 1} ${target.category}`);
  }

  function cycleSpeed() {
    setPlaybackSpeed((s) => (s === 1 ? 0.5 : s === 0.5 ? 0.25 : 1));
  }

  function handleStageTouchStart(e) {
    if (cameraMode !== 'pov' || !fights.length || e.touches.length !== 1) return;
    if (e.target.closest('.coach-cinema-bar, button, select, input')) {
      stageSwipeRef.current = null;
      return;
    }
    stageSwipeRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }

  function handleStageTouchEnd(e) {
    const start = stageSwipeRef.current;
    stageSwipeRef.current = null;
    if (!start || !e.changedTouches.length) return;
    const dx = e.changedTouches[0].clientX - start.x;
    const dy = e.changedTouches[0].clientY - start.y;
    if (Math.abs(dx) < 55 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
    stepClip(dx < 0 ? 1 : -1);
  }

  useEffect(() => {
    const onPresentationKey = (e) => {
      if (e.target && ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(e.target.tagName)) return;
      if (e.code === 'ArrowRight' && fights.length) {
        e.preventDefault();
        stepClip(1);
      } else if (e.code === 'ArrowLeft' && fights.length) {
        e.preventDefault();
        stepClip(-1);
      } else if (e.code === 'Space' && cameraMode === 'pov' && replay) {
        e.preventDefault();
        handleTogglePlay();
      }
    };
    window.addEventListener('keydown', onPresentationKey);
    return () => window.removeEventListener('keydown', onPresentationKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fights, currentClipIdx, cameraMode, replay, playing, activeClip, roundStartMs, roundDurationMs]);

  return (
    <section className="coach-viewer-wrap">
      <div className="coach-viewer-toolbar">
        <button type="button" className="coach-btn" onClick={onBack}>
          <ArrowLeft size={15} />
          Back
        </button>
        <strong>
          {mapMeta?.display_name || 'Map'}
          {matchId ? ` · Match ${matchId.slice(0, 8)}` : ' · 3D Flash Lab'}
        </strong>
        <div className="coach-viewer-actions">
          {replay && (
            <select aria-label="POV Player" value={povPuuid} onChange={(e) => setPovPuuid(e.target.value)}>
              {Object.entries(replay.players || {}).map(([pid, info]) => (
                <option key={pid} value={pid}>
                  {info.agent || '?'} · {info.name || pid.slice(0, 6)}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="coach-btn coach-btn-accent"
            disabled={simulating}
            onClick={() => handleSimulateFlash('overhand')}
          >
            <Sparkles size={14} />
            {simulating ? 'Simulating…' : 'Left-click Flash'}
          </button>
          <button type="button" className="coach-btn" disabled={simulating} onClick={() => handleSimulateFlash('underhand')}>
            Right-click Pop
          </button>
        </div>
      </div>

      <div className={matchId ? 'coach-study-layout' : ''}>
        <div
          className="coach-viewer-stage"
          onTouchStart={handleStageTouchStart}
          onTouchEnd={handleStageTouchEnd}
        >
          <div ref={mountRef} className="coach-viewer-canvas" />
          {status && <div className="coach-viewer-banner">{status}</div>}
          {error && <div className="coach-viewer-banner coach-viewer-error">{error}</div>}
          {notice && <div className="coach-viewer-banner">{notice}</div>}

          {cameraMode === 'pov' && replay && (
            <>
              <div className="coach-crosshair" aria-hidden="true" />
              {fights.length > 1 && <div className="coach-swipe-hint">Swipe ◀ ▶ clips</div>}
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

          {replay && <canvas ref={minimapRef} width={150} height={150} className="coach-minimap" />}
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
              {lastLabThrow && (
                <div className="coach-row-actions" style={{ marginTop: 8 }}>
                  <button type="button" className="coach-btn" onClick={() => handleSaveLabThrow('attack')}>
                    Save Attack
                  </button>
                  <button type="button" className="coach-btn" onClick={() => handleSaveLabThrow('defense')}>
                    Save Defense
                  </button>
                </div>
              )}
            </div>
          )}

          {replay && (
            <div className="coach-cinema-bar">
              <div className="coach-scrubber-wrap">
                <input
                  type="range"
                  aria-label="Replay timeline"
                  className="coach-scrubber"
                  style={{ '--progress': `${progressPct}%` }}
                  min={0}
                  max={Math.round(roundDurationMs)}
                  step={100}
                  value={Math.min(Math.round(roundDurationMs), Math.round(uiPlayTimeMs))}
                  onChange={(e) => {
                    setActiveClip(null);
                    seekTo(Number(e.target.value));
                  }}
                />
                {roundFights.length > 0 && (
                  <div className="coach-scrubber-pins">
                    {roundFights.map((f) => {
                      const pct = Math.min(99, Math.max(1, ((f.t_ms - roundStartMs) / Math.max(1, roundDurationMs)) * 100));
                      const cls =
                        f.category === 'kill'
                          ? 'coach-scrubber-pin is-kill'
                          : f.category === 'death' || f.category === 'fall'
                            ? 'coach-scrubber-pin is-death'
                            : 'coach-scrubber-pin';
                      return (
                        <button
                          key={f.fight_id}
                          type="button"
                          className={cls}
                          style={{ left: `${pct}%` }}
                          title={`Jump to ${f.category} vs ${f.metrics_json?.opponent_agent || 'enemy'}`}
                          aria-label={`Jump to ${f.category}`}
                          onClick={() => jumpToFight(f)}
                        />
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="coach-cinema-controls">
                <div className="coach-cinema-left">
                  <select
                    aria-label="Round"
                    className="coach-cinema-pill"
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
                  <span className="coach-timecode">{(uiPlayTimeMs / 1000).toFixed(1)}s</span>
                </div>

                <div className="coach-cinema-center">
                  <button
                    type="button"
                    className="coach-transport-btn"
                    aria-label="Previous clip"
                    disabled={!fights.length}
                    onClick={() => stepClip(-1)}
                  >
                    <SkipBack size={16} />
                  </button>
                  <button
                    type="button"
                    className="coach-play-orb"
                    aria-label={playing ? 'Pause' : 'Play'}
                    onClick={handleTogglePlay}
                  >
                    {playing ? <Pause size={20} fill="currentColor" /> : <Play size={20} fill="currentColor" style={{ marginLeft: 2 }} />}
                  </button>
                  <button
                    type="button"
                    className="coach-transport-btn"
                    aria-label="Next clip"
                    disabled={!fights.length}
                    onClick={() => stepClip(1)}
                  >
                    <SkipForward size={16} />
                  </button>
                </div>

                <div className="coach-cinema-right">
                  <button type="button" className="coach-cinema-pill" aria-label="Playback speed" onClick={cycleSpeed}>
                    {playbackSpeed}×
                  </button>
                  <button
                    type="button"
                    className={cameraMode === 'pov' ? 'coach-cinema-pill is-on' : 'coach-cinema-pill'}
                    aria-label={cameraMode === 'pov' ? 'Switch to Free Camera' : 'Switch to POV Camera'}
                    onClick={() => setCameraMode((m) => (m === 'pov' ? 'free' : 'pov'))}
                  >
                    {cameraMode === 'pov' ? <Eye size={14} /> : <Compass size={14} />}
                    <span>{cameraMode === 'pov' ? 'POV' : 'Free'}</span>
                  </button>
                  <button
                    type="button"
                    className={audioMuted ? 'coach-cinema-pill' : 'coach-cinema-pill is-on'}
                    aria-label={audioMuted ? 'Unmute 3D Audio' : 'Mute 3D Audio'}
                    onClick={() => setAudioMuted((m) => !m)}
                  >
                    {audioMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {matchId && (
          <aside className="coach-study-sidebar">
            <div className="coach-study-sidebar-head">
              <h3>Fight Study</h3>
              <button type="button" className="coach-btn coach-btn-accent" disabled={analyzing} onClick={handleAnalyzeMatch}>
                {analyzing ? 'Analyzing…' : fights.length ? 'Re-analyze' : 'Analyze Match'}
              </button>
            </div>

            {activeLessonGrade && (
              <FlashLessonPanel
                key={activeLessonGrade.grade_id}
                getToken={() => tokenRef.current}
                gameId={gameId}
                mapId={mapMeta?.map_id}
                matchId={matchId}
                grade={activeLessonGrade}
                onShowArcs={handleShowLessonArcs}
                onUpdatedGrade={(updated) => {
                  setActiveLessonGrade((cur) => (cur?.grade_id === updated.grade_id ? updated : cur));
                  setMatchRecord((prev) =>
                    prev
                      ? {
                          ...prev,
                          utility_grades: (prev.utility_grades || []).map((g) =>
                            g.grade_id === updated.grade_id ? updated : g,
                          ),
                        }
                      : prev,
                  );
                }}
                onClose={() => {
                  setActiveLessonGrade(null);
                  flashArcsRef.current?.clear();
                  lastArcsKeyRef.current = '';
                }}
              />
            )}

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
                    <>
                      <p>
                        <strong>R{activeClip.round_num + 1}</strong> · {activeClip.category.toUpperCase()} vs{' '}
                        {activeClip.metrics_json?.opponent_agent || activeClip.metrics_json?.opponent_name}
                        {activeClip.metrics_json?.distance_m != null ? ` (${activeClip.metrics_json.distance_m} m)` : ''}
                      </p>
                      {intelClues.length > 0 && (
                        <div className="coach-intel-box">
                          <strong>How could I have known?</strong>
                          <ul>
                            {intelClues.map((c, idx) => (
                              <li key={idx}>{c.text}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </>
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
                  <div className="coach-meta">{(f.reel_tags || []).join(' · ')}</div>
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
                    <div style={{ flex: 1 }}>
                      <strong>R{g.round_num + 1}</strong> · {g.ability}
                      <div className="coach-meta">{g.better_throw_json?.verdict}</div>
                    </div>
                    <button
                      type="button"
                      className="coach-btn coach-btn-gold"
                      onClick={() => {
                        setActiveClip(null);
                        setActiveLessonGrade(g);
                        setCameraMode('free');
                        const rStart = Number(rounds[g.round_num]?.start ?? 0);
                        const tMs = Number(g.better_throw_json?.t_ms ?? rStart);
                        setRoundIndex(Number(g.round_num ?? 0));
                        seekTo(Math.max(0, tMs - rStart));
                        playingRef.current = false;
                        setPlaying(false);
                      }}
                    >
                      Teach
                    </button>
                  </div>
                ))}
              </div>
            )}
          </aside>
        )}
      </div>
    </section>
  );
}
