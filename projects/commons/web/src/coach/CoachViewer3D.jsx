import React, { useEffect, useRef, useState } from 'react';
import { configureCoachBridge } from './engine/coachBridge.js';
import { cs2, csgo } from './engine/cs2-viewer.js';
import { runViewer } from './engine/replay-core.js';
import { valorant } from './engine/valorant.js';
import './engine/replay3d.css';
import './engine/fight-study.css';

const ENGINE_MARKUP = `
<dialog id="opening" aria-labelledby="opening-title">
  <div class="opening-row"><b></b><time>0 s</time></div>
  <h2 id="opening-title" aria-live="polite"></h2>
  <progress max="5" aria-label="Opening recording"></progress>
  <p></p>
  <div class="opening-actions">
    <button type="button" class="opening-retry" hidden>Retry</button>
    <button type="button" class="opening-back">Back to Tape</button>
  </div>
</dialog>
<header id="tape-hdr">
  <div class="tape-hdr-left">
    <button type="button" id="coach-back-btn" class="coach-studio-back">← Tape</button>
    <h1 id="title">3D round</h1>
    <select id="round" aria-label="Round"></select>
    <button type="button" id="browse-rounds" hidden>Recordings</button>
  </div>
  <div class="coach-mode-seg" id="coach-mode-seg" role="group" aria-label="Viewer mode">
    <button type="button" id="full-link" class="is-active" aria-pressed="true">Full Replay</button>
    <button type="button" id="study-link" aria-pressed="false">Fight Study</button>
  </div>
  <div class="coach-hdr-right">
    <select id="quality-tier" aria-label="Replay quality" title="Replay quality. Inspect sharpens paused frames.">
      <option value="120fps">120 fps</option>
      <option value="60fps">60 fps</option>
      <option value="low">Low power</option>
      <option value="inspect">Inspect</option>
    </select>
    <button type="button" id="coach-share-btn" hidden>Share</button>
    <button type="button" id="drawer-toggle" aria-expanded="false" aria-controls="tape-drawer">Panel</button>
    <details class="hdr-more" id="tools-menu"><summary aria-label="More viewer tools">More ▾</summary><div class="hdr-pop">
      <div class="hdr-tools-grid">
        <button type="button" id="round-eyes" hidden>Your eyes</button>
        <button type="button" id="round-pov" hidden>Killer's eyes</button>
        <button type="button" id="btn-punch" class="obs-btn" aria-pressed="true" hidden>Aim punch</button>
        <button type="button" id="btn-xray" class="obs-btn" aria-pressed="true" hidden title="Toggle X-ray outlines (X)">X-ray</button>
        <button type="button" id="btn-radar" class="obs-btn" aria-pressed="false" hidden title="Toggle tactical radar (M)">Radar</button>
        <button type="button" id="btn-pip" class="obs-btn" aria-pressed="false" hidden title="Toggle enemy picture-in-picture (P)">Enemy PiP</button>
        <button type="button" id="btn-intel" class="obs-btn" aria-pressed="false" hidden title="Toggle fight intel (I)">Intel</button>
        <button type="button" id="btn-quiz" class="obs-btn" aria-pressed="false" hidden title="Pause 2 s before a fight and read the clues first (Q)">Quiz me</button>
        <button type="button" id="btn-flash-lab" class="obs-btn" aria-pressed="false" hidden title="Grade your flashes and test 3D bounce trajectories (F)">Flash Lab</button>
        <button type="button" id="btn-audio" class="obs-btn" aria-pressed="false" hidden title="Toggle stereo footsteps, shots, and hit cues (A)">Sound</button>
      </div>
      <div class="hdr-sep"></div>
      <label class="muted">Follow <select id="follow"></select></label>
      <label class="muted"><input type="checkbox" id="names" checked> Names</label>
      <label class="muted"><input type="checkbox" id="calls" checked> Callouts</label>
      <a id="flat" class="muted" href="#" hidden>2D map</a>
      <button type="button" id="mode" hidden>Full round</button>
    </div></details>
  </div>
</header>
<dialog id="round-picker" aria-label="Local demos and rounds">
  <form method="dialog"><strong>Recordings &amp; Rounds</strong><button>Close</button></form>
  <div id="round-list">Loading rounds…</div>
</dialog>
<section id="gotv" hidden aria-label="Players and score">
  <div id="team-CT" role="group" aria-label="CT players"></div>
  <div id="gotv-center"><strong id="gotv-score"></strong><span id="gotv-alive"></span><b id="gotv-bomb"></b></div>
  <div id="team-T" role="group" aria-label="T players"></div>
</section>
<section id="story" hidden aria-live="polite"><span id="credit"></span><h2 id="sentence"></h2></section>
<div id="wrap">
  <div id="stage"><div id="labels"></div><canvas id="diagram" hidden></canvas><div id="msg" role="status">Opening the replay viewer…</div>
    <div id="gotv-result"></div>
    <div id="hud" hidden>
      <div id="hud-damage"><span></span></div>
      <div id="hud-smoke" hidden></div>
      <div id="hud-blind" hidden><span id="hud-blind-txt"></span></div>
      <div id="hud-death-vignette" hidden></div>
      <div id="hud-death" hidden><strong id="hud-death-text"></strong><button type="button" id="hud-death-killer" hidden>Killer's eyes</button><button type="button" id="hud-death-rw">Rewind 3s</button></div>
      <div id="hud-score"><b id="hud-us"></b><time id="hud-clock"></time><b id="hud-them"></b></div>
      <div id="hud-ability" hidden></div>
      <div id="hud-pov-tag" hidden></div>
      <div id="hud-feed"></div>
      <div id="hud-horizon" hidden></div>
      <div id="reticle"></div>
      <div id="hud-threat" hidden></div>
      <div id="hud-spray-verdict" hidden></div>
      <div id="hud-telemetry"><span id="hud-move" class="hud-pill good">STILL</span><span id="hud-burst" class="hud-pill good" hidden></span><span id="hud-weapon" class="hud-pill neutral" hidden></span></div>
    </div>
    <div id="hud-notice" hidden></div>
    <div id="hud-pause-pill" hidden aria-live="polite"></div>
    <div id="obs-radar-wrap" hidden><canvas id="obs-radar"></canvas></div>
    <button type="button" id="pip-frame" hidden aria-label="Swap to enemy eyes"><span id="pip-label"></span></button>
    <section id="flash-compare-bar" hidden aria-live="polite"></section>
    <section id="coach-card" hidden aria-live="polite">
      <div class="coach-head"><span class="coach-tag" id="coach-tag"></span><button type="button" class="coach-close" id="coach-close" aria-label="Hide takeaway">✕</button></div>
      <div class="coach-row"><span class="coach-lbl">Happened</span><span class="coach-what" id="coach-what"></span></div>
      <div class="coach-row"><span class="coach-lbl">Next time</span><span class="coach-fix" id="coach-fix"></span></div>
      <div class="coach-actions">
        <button type="button" class="eng-btn" id="coach-replay">Replay slow</button>
        <button type="button" class="eng-btn accent" id="coach-action" hidden></button>
        <button type="button" class="eng-btn primary" id="coach-next">Got it → Next</button>
      </div>
    </section>
    <section id="quiz-card" hidden aria-live="polite">
      <div class="quiz-head"><strong id="quiz-title">Read the fight first</strong><span id="quiz-score"></span></div>
      <p id="quiz-prompt">Where is the enemy, what clue told you, and what is your play right now?</p>
      <div class="quiz-actions" id="quiz-actions">
        <button type="button" id="quiz-reveal" class="quiz-primary">Reveal X-ray and clues (R)</button>
        <button type="button" id="quiz-play">Play 2 s without spoilers</button>
      </div>
      <div class="quiz-grade" id="quiz-grade" hidden>
        <span>Did you call it before the reveal?</span>
        <button type="button" id="quiz-hit" class="quiz-good">Caught it</button>
        <button type="button" id="quiz-miss" class="quiz-miss">Missed it</button>
      </div>
    </section>
    <div id="clip-progress" hidden><div id="clip-progress-bar"></div></div>
  </div>
  <aside id="tape-drawer" hidden aria-label="Analysis panel">
    <div class="drawer-head">
      <div class="drawer-tabs" role="tablist" aria-label="Analysis views">
        <button type="button" role="tab" id="drawer-tab-events" data-drawer="events" aria-selected="true">Events</button>
        <button type="button" role="tab" id="drawer-tab-intel" data-drawer="intel" aria-selected="false" hidden>Intel</button>
        <button type="button" role="tab" id="drawer-tab-flash" data-drawer="flash" aria-selected="false" hidden>Flash Lab</button>
        <button type="button" role="tab" id="drawer-tab-notes" data-drawer="notes" aria-selected="false" hidden>Notes</button>
      </div>
      <button type="button" id="drawer-close" class="drawer-close" aria-label="Close panel">✕</button>
    </div>
    <div class="drawer-body">
      <div id="drawer-pane-events" class="drawer-pane">
        <div id="round-box"><h2>Round events</h2><div id="feed"></div></div>
        <details class="key muted"><summary>Shortcuts</summary>
          <p id="shortcuts-text">Space plays/pauses, ← → jump events, , / . step 0.1 s, E flips POV, X toggles X-ray, M radar, P PiP, A sound, L loop, N notes, Esc closes panels.</p>
          <span id="flash-keys" hidden></span>
          <span id="about-map">Map geometry streams directly from your installed private map package.</span>
        </details>
      </div>
      <div id="drawer-pane-intel" class="drawer-pane" hidden>
        <section id="obs-intel" aria-label="Fight intel"></section>
      </div>
      <div id="drawer-pane-flash" class="drawer-pane" hidden>
        <section id="flash-panel" aria-label="Flash Lab and Grader"></section>
      </div>
      <div id="drawer-pane-notes" class="drawer-pane" hidden>
        <section id="notes-panel" aria-label="Film review notes"></section>
      </div>
    </div>
  </aside>
</div>
<p id="aimline" hidden aria-live="polite"></p>
<nav id="moment-nav" aria-label="Key moments" hidden>
  <div id="moment-filters" role="group" aria-label="Filter clips" hidden></div>
  <div id="moment-strip" role="list" aria-label="Clips"></div>
  <div id="moment-controls"><button id="prev" title="Previous clip (J or ←)">Prev</button><button id="clip" title="Play or pause slow-mo clip (Space)">Replay slow</button><button id="next" title="Next clip (K or →)">Next</button><button id="eyes" aria-pressed="false" title="Toggle Your eyes (E)">Your eyes</button><button id="moment-pov" aria-pressed="false" hidden title="Toggle Killer's eyes (E)">Killer's eyes</button><button id="reel" aria-pressed="false" title="Auto-advance through clips (G)">Auto-reel</button><button id="loop-clip" aria-pressed="false" title="Loop this clip (L)">Loop</button><label id="slow-wrap" hidden><input type="checkbox" id="slow"> Full slow-mo (V)</label><button id="all" hidden>Show all</button></div>
</nav>
<div id="bar">
  <div id="seek-wrap">
    <div id="seek-ribbon" aria-hidden="true">
      <div id="seek-fill"></div>
      <div id="seek-pins"></div>
      <div id="seek-playhead"></div>
    </div>
    <div id="seek-tip" hidden aria-hidden="true"></div>
    <input type="range" id="seek" min="0" max="100" step="0.05" value="0" aria-label="Round timeline">
  </div>
  <div class="transport-row">
    <span id="clock">00:00 / 00:00</span>
    <span class="transport-center">
      <button type="button" id="prev-ev" class="tr-icon" title="Previous event (←)" aria-label="Previous event"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5v14M18 5 8 12l10 7z"/></svg></button>
      <button type="button" id="rw3" class="tr-step" title="Rewind 3 seconds">−3s</button>
      <button type="button" id="step-back" class="tr-step" title="Step back 0.1 seconds (,)">−0.1s</button>
      <button type="button" id="play" class="tr-play" title="Play or pause (Space)" aria-label="Play"><svg viewBox="0 0 24 24" aria-hidden="true"><path id="play-glyph" d="M8 5v14l11-7z"/></svg></button>
      <button type="button" id="step-fwd" class="tr-step" title="Step forward 0.1 seconds (.)">+0.1s</button>
      <button type="button" id="next-ev" class="tr-icon" title="Next event (→)" aria-label="Next event"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 5v14M6 5l10 7-10 7z"/></svg></button>
    </span>
    <span class="transport-right">
      <select id="speed" aria-label="Playback speed"><option value="0.25">0.25×</option><option value="0.5">0.5×</option><option value="1" selected>1×</option><option value="2">2×</option><option value="4">4×</option></select>
      <button type="button" id="bar-audio" class="tr-pill" aria-pressed="false" title="Toggle directional sound (A)" aria-label="Toggle sound"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9h4l5-4v14l-5-4H3zM16 8q4 4 0 8M19 5q7 7 0 14"/></svg></button>
      <button type="button" id="bar-loop" class="tr-pill" aria-pressed="false" title="Loop round (L)" aria-label="Loop round"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 10V8a3 3 0 0 0-3-3H4m3-3L4 5l3 3M4 14v2a3 3 0 0 0 3 3h13m-3-3 3 3-3 3"/></svg></button>
      <button type="button" id="bar-expand" class="tr-pill" aria-pressed="false" title="Expand viewer" aria-label="Expand viewer"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5M15 4h5v5M4 15v5h5M20 15v5h-5"/></svg></button>
    </span>
  </div>
</div>
`;

function createOpeningDialog(rootEl, label, onRetry, onBack) {
  const dlg = rootEl.querySelector('#opening');
  if (!dlg) return null;
  const badge = dlg.querySelector('.opening-row b');
  const timeEl = dlg.querySelector('.opening-row time');
  const titleEl = dlg.querySelector('#opening-title');
  const progEl = dlg.querySelector('progress');
  const detailEl = dlg.querySelector('p');
  const retryBtn = dlg.querySelector('.opening-retry');
  const backBtn = dlg.querySelector('.opening-back');
  const startedAt = performance.now();
  let closed = false;

  if (badge) badge.textContent = label || 'TAPE 3D';
  if (titleEl) titleEl.textContent = 'Opening 3D viewer…';
  if (detailEl) detailEl.textContent = 'Reading local SSD cache & replay data';
  if (progEl) progEl.value = 1;
  if (retryBtn) {
    retryBtn.hidden = true;
    retryBtn.onclick = () => onRetry?.();
  }
  if (backBtn) {
    backBtn.onclick = () => {
      onBack?.();
    };
  }
  try {
    if (typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
    else dlg.setAttribute('open', '');
  } catch {
    dlg.setAttribute('open', '');
  }

  const timer = setInterval(() => {
    if (closed || !timeEl) return;
    const elapsed = Math.floor((performance.now() - startedAt) / 1000);
    timeEl.textContent = `${elapsed} s`;
  }, 500);

  return {
    advance(step, title, detail) {
      if (closed) return;
      if (progEl && Number.isFinite(step)) progEl.value = Math.max(1, Math.min(5, step));
      if (titleEl && title) titleEl.textContent = title;
      if (detailEl && detail != null) detailEl.textContent = detail;
    },
    fail(title, detail) {
      if (closed) return;
      clearInterval(timer);
      if (titleEl) titleEl.textContent = title || 'Could not open 3D view';
      if (detailEl) detailEl.textContent = detail || '';
      if (retryBtn) retryBtn.hidden = false;
    },
    finish() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      try {
        if (typeof dlg.close === 'function' && dlg.open) dlg.close();
      } catch {
        // Ignore close errors if detached.
      }
      dlg.removeAttribute('open');
    },
  };
}

export default function CoachViewer3D({
  token = '',
  shareToken = null,
  sharedMatch = null,
  maps = [],
  matches = [],
  mapMeta,
  matchId = null,
  initialClip = null,
  playlist = null,
  initialMode = null,
  initialRound = null,
  initialTimeSec = null,
  initialClipIndex = null,
  initialLens = null,
  initialThrowId = null,
  gameId = 'valorant',
  localSession = null,
  notesApi = null,
  isCloudMatch = true,
  localNodeUrl = null,
  onBack,
  onShareClip = null,
  onSelectRecording = null,
  onRecordingChanged = null,
}) {
  const playlistRef = useRef(playlist);
  playlistRef.current = playlist;
  const rootRef = useRef(null);
  const controllerRef = useRef(null);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const mapsRef = useRef(maps);
  mapsRef.current = maps;
  const matchesRef = useRef(matches);
  matchesRef.current = matches;
  const mapMetaRef = useRef(mapMeta);
  mapMetaRef.current = mapMeta;
  const sharedMatchRef = useRef(sharedMatch);
  sharedMatchRef.current = sharedMatch;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const onShareClipRef = useRef(onShareClip);
  onShareClipRef.current = onShareClip;
  const onSelectRecordingRef = useRef(onSelectRecording);
  onSelectRecordingRef.current = onSelectRecording;
  const onRecordingChangedRef = useRef(onRecordingChanged);
  onRecordingChangedRef.current = onRecordingChanged;

  const initialOptsRef = useRef({});
  initialOptsRef.current = {
    initialMode,
    initialRound,
    initialTimeSec,
    initialClip,
    initialClipIndex,
    initialLens,
  };

  // Viewer mode state synced with the single-mount imperative controller (never remounts WebGL on mode switch).
  const [viewerMode, setViewerMode] = useState(() => {
    if (initialMode) return initialMode;
    if (!matchId) return 'lab';
    return initialClip ? 'study' : 'round';
  });
  const viewerModeRef = useRef(viewerMode);
  viewerModeRef.current = viewerMode;
  const [retryNonce, setRetryNonce] = useState(0);

  const mapKey = mapMeta?.map_id || mapMeta?.display_name || '';

  useEffect(() => {
    const rootEl = rootRef.current;
    if (!rootEl) return undefined;

    const activeMapMeta = mapMetaRef.current;
    const isSourceGame = gameId === 'csgo' || gameId === 'cs2';
    const activeGame = localSession?.game || (gameId === 'csgo' ? csgo : gameId === 'cs2' ? cs2 : valorant);
    const {
      initialMode: initModeProp,
      initialRound: initRoundProp,
      initialTimeSec: initTimeProp,
      initialClip: initClipProp,
      initialClipIndex: initClipIdxProp,
      initialLens: initLensProp,
    } = initialOptsRef.current;
    const startMode = initModeProp || (!matchId ? 'lab' : initClipProp ? 'study' : 'round');
    const startRound =
      initRoundProp != null && Number.isFinite(Number(initRoundProp))
        ? Math.max(0, Number(initRoundProp))
        : Number(initClipProp?.round_num ?? 0);
    const startTime =
      initTimeProp != null && Number.isFinite(Number(initTimeProp))
        ? Math.max(0, Number(initTimeProp))
        : null;
    const tInRound = initClipProp?.metrics_json?.t_in_round_ms;
    const clipFightAt =
      tInRound != null && Number.isFinite(Number(tInRound))
        ? Math.max(0, Math.round(Number(tInRound) / 10) / 100)
        : null;
    const clipIndex =
      initClipIdxProp != null && Number.isFinite(Number(initClipIdxProp))
        ? Math.max(0, Number(initClipIdxProp))
        : null;
    setViewerMode(startMode);
    viewerModeRef.current = startMode;

    configureCoachBridge({
      getToken: () => tokenRef.current,
      shareToken,
      sharedMatch: sharedMatchRef.current,
      gameId,
      localNodeUrl,
      maps: mapsRef.current,
      mapMeta: activeMapMeta,
      matches: matchesRef.current,
    });

    rootEl.innerHTML = ENGINE_MARKUP;

    const opening = playlistRef.current ? null : createOpeningDialog(
      rootEl,
      isSourceGame
        ? matchId
          ? `${gameId.toUpperCase()} 3D REPLAY`
          : `${gameId.toUpperCase()} 3D MAP`
        : startMode === 'study'
          ? 'FIGHT STUDY'
          : startMode === 'lab'
            ? '3D FLASH LAB'
            : 'FULL REPLAY',
      () => setRetryNonce((n) => n + 1),
      () => onBackRef.current?.(),
    );

    const backBtn = rootEl.querySelector('#coach-back-btn');
    if (backBtn) backBtn.onclick = () => onBackRef.current?.();

    const modeSeg = rootEl.querySelector('#coach-mode-seg');
    if (modeSeg) modeSeg.hidden = !matchId || isSourceGame;
    const fullBtn = rootEl.querySelector('#full-link');
    const studyBtn = rootEl.querySelector('#study-link');
    const syncModeButtons = (mode) => {
      const isStudy = mode === 'study';
      if (fullBtn) {
        fullBtn.classList.toggle('is-active', !isStudy);
        fullBtn.setAttribute('aria-pressed', String(!isStudy));
      }
      if (studyBtn) {
        studyBtn.classList.toggle('is-active', isStudy);
        studyBtn.setAttribute('aria-pressed', String(isStudy));
      }
    };
    syncModeButtons(startMode);
    const switchMode = (mode) => {
      if (isSourceGame || !matchId || viewerModeRef.current === mode) return;
      const controller = controllerRef.current;
      if (!controller) return;
      setViewerMode(mode);
      viewerModeRef.current = mode;
      syncModeButtons(mode);
      controller.setViewerMode?.(mode);
      const live = controller.getShareState?.();
      onRecordingChangedRef.current?.({ id: matchId, round: live?.round ?? startRound, mode });
    };
    if (fullBtn) fullBtn.onclick = () => switchMode('round');
    if (studyBtn) {
      studyBtn.hidden = !matchId || isSourceGame;
      studyBtn.onclick = () => switchMode('study');
    }

    const shareBtn = rootEl.querySelector('#coach-share-btn');
    let shareResetTimer = null;
    if (shareBtn && matchId && typeof onShareClipRef.current === 'function') {
      shareBtn.hidden = false;
      shareBtn.textContent = 'Share';
      shareBtn.onclick = async () => {
        clearTimeout(shareResetTimer);
        shareBtn.disabled = true;
        shareBtn.textContent = 'Copying…';
        try {
          const liveState = controllerRef.current?.getShareState?.();
          const roundSel = rootEl.querySelector('#round');
          const seekEl = rootEl.querySelector('#seek');
          const result = await onShareClipRef.current?.(
            liveState || {
              round: roundSel && roundSel.value !== '' ? Number(roundSel.value) || 0 : startRound,
              t: seekEl && seekEl.value !== '' ? Number(Number(seekEl.value).toFixed(2)) : undefined,
              mode: viewerModeRef.current,
            },
          );
          const copied = typeof result === 'object' ? result?.copied : Boolean(result);
          const published = typeof result === 'object' ? Boolean(result?.published) : false;
          const url = typeof result === 'object' ? result?.url : '';
          if (copied) {
            shareBtn.textContent = published ? 'Made public · Copied!' : 'Link copied!';
          } else if (url) {
            window.prompt('Copy public replay link', url);
            shareBtn.textContent = published ? 'Made public · Ready' : 'Link ready';
          } else {
            shareBtn.textContent = 'Copy failed';
          }
        } catch {
          shareBtn.textContent = 'Copy failed';
        } finally {
          shareBtn.disabled = false;
          shareResetTimer = setTimeout(() => {
            if (shareBtn.isConnected) shareBtn.textContent = 'Share';
          }, 2400);
        }
      };
    }

    const qs = new URLSearchParams();
    if (isSourceGame) {
      if (matchId) {
        qs.set('replay', matchId);
        if (startRound > 0) qs.set('round', String(startRound));
        if (startTime != null && Number.isFinite(startTime)) {
          qs.set('t', String(startTime));
        }
        qs.set('view', 'round');
        qs.set('eyes', '1');
      } else if (activeMapMeta?.map_id || activeMapMeta?.display_name) {
        qs.set('map', activeMapMeta.map_id || activeMapMeta.display_name);
      }
    } else if (matchId) {
      qs.set('replay', matchId);
      if (startMode !== 'study' || initRoundProp != null || initClipProp || startTime != null || clipIndex != null || initLensProp) {
        qs.set('round', String(startRound));
      }
      if (startTime != null && Number.isFinite(startTime)) {
        qs.set('t', String(startTime));
      } else if (clipFightAt != null && Number.isFinite(clipFightAt)) {
        if (startMode === 'study') {
          qs.set('fightAt', String(clipFightAt));
        } else {
          qs.set('t', String(Math.max(0, Number((clipFightAt - 3.5).toFixed(2)))));
        }
      }
      if (clipIndex != null) qs.set('clip', String(clipIndex));
      if (initLensProp) qs.set('lens', initLensProp);
      if (startMode === 'study') {
        qs.set('view', 'study');
      } else {
        qs.set('view', 'round');
        qs.set('eyes', '1');
        if (startMode === 'lab') qs.set('lab', '1');
      }
    } else if (activeMapMeta?.display_name) {
      qs.set('map', activeMapMeta.display_name);
      qs.set('lab', '1');
      if (initialThrowId) qs.set('throw', initialThrowId);
    }

    const notesEnabled = Boolean(matchId && notesApi) && (!isSourceGame || isCloudMatch);
    const controller = runViewer(activeGame, opening, {
      notesEnabled,
      playlist: playlistRef.current ? () => playlistRef.current : null,
      initialClip: initClipProp,
      query: localSession?.query ?? qs.toString(),
      rootEl,
      onBack: () => onBackRef.current?.(),
      onShare: onShareClipRef.current ? (ctx) => onShareClipRef.current?.(ctx) : undefined,
      onSelectRecording: onSelectRecordingRef.current ? (row) => onSelectRecordingRef.current?.(row) : undefined,
      onRecordingChanged: onRecordingChangedRef.current ? (row) => onRecordingChangedRef.current?.(row) : undefined,
      onOpenStudy: () => switchMode('study'),
      onToggleFullTools: () => switchMode('round'),
    });
    controllerRef.current = controller;

    // Collaborative timestamped film-review notes inside #notes-panel (imperative, zero 60fps React renders)
    let notesCancelled = false;
    let notesStampTimer = null;
    const notesPanel = rootEl.querySelector('#notes-panel');
    const notesTab = rootEl.querySelector('#drawer-tab-notes');
    const notesPane = rootEl.querySelector('#drawer-pane-notes');
    const fmtNoteTime = (sec) => {
      const a = Math.max(0, Number(sec) || 0);
      return `${String(Math.floor(a / 60)).padStart(2, '0')}:${(a % 60).toFixed(2).padStart(5, '0')}`;
    };
    const escNote = (s) =>
      String(s ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');
    let notesState = [];
    let notesErr = '';
    let notesBusy = false;

    if (notesTab) notesTab.hidden = !notesEnabled;

    const updateLiveStamp = () => {
      if (notesCancelled || !notesPanel || !notesPane || notesPane.hidden) return;
      const stampEl = notesPanel.querySelector('#note-live-stamp');
      if (!stampEl) return;
      const live = controllerRef.current?.getShareState?.() || { round: startRound, t: 0, mode: viewerModeRef.current };
      const label = `R${(live.round ?? 0) + 1} · ${fmtNoteTime(live.t ?? 0)}`;
      if (stampEl.textContent !== label) stampEl.textContent = label;
    };

    const mountNotesShell = () => {
      if (!notesPanel || !notesEnabled) return;
      const canPost = Boolean(tokenRef.current) && !shareToken;
      const live = controllerRef.current?.getShareState?.() || { round: startRound, t: 0, mode: viewerModeRef.current };
      const stampLabel = `R${(live.round ?? 0) + 1} · ${fmtNoteTime(live.t ?? 0)}`;
      const composerHtml = canPost
        ? `<form class="note-form" id="note-form">` +
          `<div class="note-form-top"><span class="note-stamp-pill" id="note-live-stamp">${escNote(stampLabel)}</span>` +
          `<select id="note-tag" aria-label="Note category"><option value="note">Note</option><option value="timing">Timing</option><option value="utility">Utility</option><option value="callout">Callout</option><option value="good">Good play</option></select></div>` +
          `<textarea id="note-text" rows="2" maxlength="500" placeholder="Pin a note at this moment…"></textarea>` +
          `<div class="note-form-actions"><button type="submit" id="note-submit" class="fl-btn primary">Pin note</button></div>` +
          `</form>`
        : `<p class="fl-empty">Sign in to Cozy Commons to pin timestamped film-review notes on this replay.</p>`;
      notesPanel.innerHTML = composerHtml + `<p class="fl-empty" id="note-err" role="alert" hidden></p><div class="note-list" id="note-list"></div>`;

      const form = notesPanel.querySelector('#note-form');
      if (form) {
        form.onsubmit = async (e) => {
          e.preventDefault();
          const txtEl = notesPanel.querySelector('#note-text');
          const tagEl = notesPanel.querySelector('#note-tag');
          const text = String(txtEl?.value || '').trim();
          if (!text || notesBusy) return;
          const snap = controllerRef.current?.getShareState?.() || { round: startRound, t: 0, mode: viewerModeRef.current };
          notesBusy = true;
          notesErr = '';
          renderNotesList();
          try {
            const res = await notesApi.addMatchNote(tokenRef.current, matchId, {
              gameId,
              roundNum: Number(snap.round ?? 0),
              tSec: Number(snap.t ?? 0),
              mode: snap.mode === 'study' ? 'study' : snap.mode === 'lab' ? 'lab' : 'round',
              tag: tagEl?.value || 'note',
              text,
            });
            if (notesCancelled) return;
            notesState = Array.isArray(res?.notes) ? res.notes : notesState;
            if (txtEl) txtEl.value = '';
          } catch (err) {
            if (!notesCancelled) notesErr = err?.message || 'Could not save note.';
          } finally {
            notesBusy = false;
            renderNotesList();
          }
        };
      }
      notesStampTimer = setInterval(updateLiveStamp, 250);
    };

    const renderNotesList = () => {
      if (!notesPanel || notesCancelled) return;
      if (notesTab) {
        notesTab.hidden = !notesEnabled;
        notesTab.textContent = notesState.length ? `Notes (${notesState.length})` : 'Notes';
      }
      if (!notesEnabled) return;
      const submitBtn = notesPanel.querySelector('#note-submit');
      if (submitBtn) {
        submitBtn.disabled = notesBusy;
        submitBtn.textContent = notesBusy ? 'Saving…' : 'Pin note';
      }
      const errEl = notesPanel.querySelector('#note-err');
      if (errEl) {
        errEl.hidden = !notesErr;
        errEl.textContent = notesErr || '';
      }
      const listEl = notesPanel.querySelector('#note-list');
      if (!listEl) return;
      const canCopy = typeof onShareClipRef.current === 'function';
      listEl.innerHTML = notesState.length
        ? notesState
            .map((n) => {
              const author = n.author_username ? `@${n.author_username}` : n.author_name || 'Player';
              const tagLabel = { note: 'Note', timing: 'Timing', utility: 'Utility', callout: 'Callout', good: 'Good play' }[n.tag] || 'Note';
              return (
                `<article class="note-card" data-note-id="${escNote(n.id)}">` +
                `<div class="note-card-head">` +
                `<button type="button" class="note-jump" data-jump-round="${Number(n.round_num)}" data-jump-t="${Number(n.t_sec)}">R${Number(n.round_num) + 1} · ${escNote(fmtNoteTime(n.t_sec))}</button>` +
                `<span class="note-tag note-tag-${escNote(n.tag)}">${escNote(tagLabel)}</span>` +
                `<span class="note-author">${escNote(author)}</span>` +
                `</div>` +
                `<p class="note-body">${escNote(n.text)}</p>` +
                `<div class="note-card-actions">` +
                (canCopy ? `<button type="button" class="fl-btn" data-copy-note="${escNote(n.id)}">Copy link</button>` : '') +
                (n.can_delete ? `<button type="button" class="fl-del" data-del-note="${escNote(n.id)}" aria-label="Delete note">✕</button>` : '') +
                `</div>` +
                `</article>`
              );
            })
            .join('')
        : `<p class="fl-empty">No review notes yet. Pause at a key play and pin a note so anyone opening this link can jump straight to it.</p>`;

      for (const btn of listEl.querySelectorAll('[data-jump-round]')) {
        btn.onclick = () => {
          const rNum = Number(btn.dataset.jumpRound);
          const tSec = Number(btn.dataset.jumpT);
          Promise.resolve(controllerRef.current?.jumpTo?.(rNum, tSec)).catch(() => {});
        };
      }
      for (const btn of listEl.querySelectorAll('[data-copy-note]')) {
        btn.onclick = async () => {
          const note = notesState.find((n) => n.id === btn.dataset.copyNote);
          if (!note || typeof onShareClipRef.current !== 'function') return;
          btn.disabled = true;
          btn.textContent = 'Copying…';
          try {
            const r = await onShareClipRef.current({ round: note.round_num, t: note.t_sec, mode: note.mode || 'round' });
            const copied = typeof r === 'object' ? r?.copied : Boolean(r);
            const published = typeof r === 'object' ? Boolean(r?.published) : false;
            const url = typeof r === 'object' ? r?.url : '';
            if (copied) btn.textContent = published ? 'Made public · Copied!' : 'Copied!';
            else if (url) {
              window.prompt('Copy timestamped replay link', url);
              btn.textContent = 'Ready';
            } else {
              btn.textContent = 'Copy failed';
            }
          } catch {
            btn.textContent = 'Copy failed';
          } finally {
            btn.disabled = false;
            setTimeout(() => { if (btn.isConnected) btn.textContent = 'Copy link'; }, 1800);
          }
        };
      }
      for (const btn of listEl.querySelectorAll('[data-del-note]')) {
        btn.onclick = async () => {
          const id = btn.dataset.delNote;
          if (!id || !tokenRef.current) return;
          try {
            const res = await notesApi.deleteMatchNote(tokenRef.current, matchId, id, { gameId });
            if (!notesCancelled) {
              notesState = Array.isArray(res?.notes) ? res.notes : notesState.filter((n) => n.id !== id);
              renderNotesList();
            }
          } catch (err) {
            if (!notesCancelled) {
              notesErr = err?.message || 'Could not delete note.';
              renderNotesList();
            }
          }
        };
      }
    };

    if (notesEnabled && notesPanel) {
      mountNotesShell();
      renderNotesList();
      notesApi.listMatchNotes(matchId, { token: tokenRef.current, gameId, shareToken })
        .then((res) => {
          if (notesCancelled) return;
          notesState = Array.isArray(res?.notes) ? res.notes : [];
          renderNotesList();
        })
        .catch(() => {});
    }

    return () => {
      notesCancelled = true;
      clearTimeout(shareResetTimer);
      clearInterval(notesStampTimer);
      controllerRef.current = null;
      opening?.finish();
      controller?.();
      rootEl.innerHTML = '';
    };
  }, [matchId, mapKey, gameId, isCloudMatch, localNodeUrl, initialThrowId, shareToken, retryNonce, localSession, notesApi]);

  useEffect(() => {
    if (playlist) controllerRef.current?.reviewClip?.();
  }, [playlist]);

  return <div ref={rootRef} className="coach-engine-root" />;
}
