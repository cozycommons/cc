import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { getCoachMatchReplay, simulateFlashThrow } from './coachApi';
import { cameraToUnrealAngles, fromViewPos, loadValorantScene, toViewPos } from './valorantSceneLoader';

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

// Binary search for the latest sample with s[0] <= targetMs.
function sampleAtTime(samples, targetMs) {
  if (!Array.isArray(samples) || !samples.length) return null;
  let lo = 0;
  let hi = samples.length - 1;
  if (targetMs < samples[0][0]) return null;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (samples[mid][0] <= targetMs) lo = mid;
    else hi = mid - 1;
  }
  return samples[lo];
}

export default function CoachViewer3D({ token, mapMeta, matchId = null, gameId = 'valorant', onBack }) {
  const mountRef = useRef(null);
  const cameraRef = useRef(null);
  const flashGroupRef = useRef(null);
  const replayGroupRef = useRef(null);
  const playerMeshesRef = useRef(new Map());
  const tokenRef = useRef(token);
  tokenRef.current = token;

  const [status, setStatus] = useState('Initializing 3D viewport…');
  const [error, setError] = useState('');
  const [simulating, setSimulating] = useState(false);
  const [flashResult, setFlashResult] = useState(null);
  const [replay, setReplay] = useState(null);
  const [roundIndex, setRoundIndex] = useState(0);
  const [playTimeMs, setPlayTimeMs] = useState(0);
  const [playing, setPlaying] = useState(false);

  const rounds = useMemo(() => {
    if (!replay) return [];
    return Array.isArray(replay.rounds) && replay.rounds.length ? replay.rounds : [{ round: 1, start: 0 }];
  }, [replay]);

  const currentRound = useMemo(
    () => rounds[roundIndex] || { round: 1, start: 0 },
    [rounds, roundIndex],
  );
  const roundStartMs = Number(currentRound.start ?? 0);
  const roundDurationMs = useMemo(() => {
    const nextRound = rounds[roundIndex + 1];
    if (nextRound && Number.isFinite(Number(nextRound.start)) && Number(nextRound.start) > roundStartMs) {
      return Math.max(10000, Math.min(240000, Number(nextRound.start) - roundStartMs));
    }
    return 120000;
  }, [rounds, roundIndex, roundStartMs]);

  const activeTracks = useMemo(() => {
    if (!replay) return null;
    if (currentRound?.tracks && typeof currentRound.tracks === 'object') return currentRound.tracks;
    return replay.tracks && typeof replay.tracks === 'object' ? replay.tracks : null;
  }, [replay, currentRound]);

  // Initialize Three.js scene, camera controls (WASD + drag look), and load private map assets.
  // Deliberately does NOT depend on `token` so routine auth refreshes never tear down the 3D scene.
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
    const camera = new THREE.PerspectiveCamera(72, (container.clientWidth || 960) / (container.clientHeight || 540), 0.1, 2000);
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

    let yaw = 0;
    let pitch = -0.35;
    const keys = new Set();
    let dragging = false;
    let lastX = 0;
    let lastY = 0;

    const onPointerDown = (e) => {
      if (e.button !== 0) return;
      dragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
    };
    const onPointerMove = (e) => {
      if (!dragging) return;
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
        camera.position.copy(loaded.center).add(new THREE.Vector3(0, 14, 18));
        camera.lookAt(loaded.center);
        const dir = new THREE.Vector3();
        camera.getWorldDirection(dir);
        yaw = Math.atan2(-dir.x, -dir.z);
        pitch = Math.asin(Math.max(-1, Math.min(1, dir.y)));
      })
      .catch((err) => {
        if (!cancelled && err?.name !== 'AbortError') {
          setError(err.message || 'Failed to load 3D map scene');
        }
      });

    let animId = 0;
    let prev = performance.now();
    const euler = new THREE.Euler(0, 0, 0, 'YXZ');
    const fwd = new THREE.Vector3();
    const right = new THREE.Vector3();

    const tick = (now) => {
      animId = requestAnimationFrame(tick);
      const dt = Math.min(0.05, (now - prev) / 1000);
      prev = now;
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
      playerMeshes.clear();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
  }, [mapMeta]);

  // Load match replay if opened for a specific match (independent of token refresh).
  useEffect(() => {
    if (!matchId) {
      setReplay(null);
      return undefined;
    }
    let cancelled = false;
    getCoachMatchReplay(tokenRef.current, matchId, gameId)
      .then((doc) => {
        if (!cancelled) {
          setReplay(doc);
          setRoundIndex(0);
          setPlayTimeMs(0);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err.message || 'Replay not available');
      });
    return () => {
      cancelled = true;
    };
  }, [matchId, gameId]);

  // Build reusable player capsule meshes once per replay/round change (zero per-frame GPU churn).
  useEffect(() => {
    const group = replayGroupRef.current;
    if (!group) return;
    disposeGroup(group);
    group.clear();
    playerMeshesRef.current.clear();
    if (!activeTracks) return;

    const capsuleGeo = new THREE.CapsuleGeometry(0.32, 1.1, 4, 8);
    const teamMats = {
      Blue: new THREE.MeshLambertMaterial({ color: 0x38bdf8 }),
      Red: new THREE.MeshLambertMaterial({ color: 0xf43f5e }),
      Other: new THREE.MeshLambertMaterial({ color: 0xa3a3a3 }),
    };
    const players = replay?.players || {};
    const firstTeam = Object.values(players)[0]?.team;

    Object.keys(activeTracks).forEach((pid, idx) => {
      const team = players[pid]?.team;
      let mat = teamMats.Other;
      if (team === 'Blue' || team === 'CT' || (team && team === firstTeam)) mat = teamMats.Blue;
      else if (team) mat = teamMats.Red;
      else mat = idx % 2 === 0 ? teamMats.Blue : teamMats.Red;

      const mesh = new THREE.Mesh(capsuleGeo, mat);
      mesh.name = pid;
      mesh.visible = false;
      group.add(mesh);
      playerMeshesRef.current.set(pid, mesh);
    });
  }, [replay, activeTracks]);

  // Advance playback clock when playing a replay.
  useEffect(() => {
    if (!playing || !replay) return undefined;
    let prev = performance.now();
    let raf = 0;
    const step = (now) => {
      const delta = now - prev;
      prev = now;
      setPlayTimeMs((t) => {
        const next = t + delta;
        if (next >= roundDurationMs) {
          setPlaying(false);
          return roundDurationMs;
        }
        return next;
      });
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, replay, roundDurationMs]);

  // Update player positions via binary search at (round.start + playTimeMs) without reallocating meshes.
  useEffect(() => {
    if (!activeTracks) return;
    const absMs = currentRound?.tracks ? playTimeMs : roundStartMs + playTimeMs;
    playerMeshesRef.current.forEach((mesh, pid) => {
      const sample = sampleAtTime(activeTracks[pid], absMs);
      if (!sample) {
        mesh.visible = false;
        return;
      }
      mesh.visible = true;
      mesh.position.copy(toViewPos(sample[1], sample[2], sample[3] - 90));
    });
  }, [activeTracks, currentRound, roundStartMs, playTimeMs]);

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

      <div className="coach-viewer-stage">
        <div ref={mountRef} className="coach-viewer-canvas" />
        {status && <div className="coach-viewer-banner">{status}</div>}
        {error && <div className="coach-viewer-banner coach-viewer-error">{error}</div>}
        <div className="coach-viewer-help">Drag to look · WASD move · Q/E down/up · Shift fast</div>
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

      {replay && (
        <div className="coach-replay-bar">
          <button type="button" className="coach-btn" onClick={() => setPlaying((p) => !p)}>
            {playing ? 'Pause' : 'Play'}
          </button>
          <label className="coach-inline-field">
            Round
            <select
              value={roundIndex}
              onChange={(e) => {
                setRoundIndex(Number(e.target.value));
                setPlayTimeMs(0);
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
            value={Math.min(Math.round(roundDurationMs), Math.round(playTimeMs))}
            onChange={(e) => setPlayTimeMs(Number(e.target.value))}
            style={{ flex: 1 }}
          />
          <span>{(playTimeMs / 1000).toFixed(1)}s</span>
        </div>
      )}
    </section>
  );
}
