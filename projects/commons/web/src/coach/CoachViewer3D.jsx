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
<header>
  <button type="button" id="coach-back-btn" class="coach-studio-back">← Tape</button>
  <h1 id="title">3D round</h1>
  <button type="button" id="browse-rounds" hidden>Rounds</button>
  <select id="round" aria-label="Round"></select>
  <label class="muted" id="naming-wrap" hidden><input type="checkbox" id="naming"> Name places</label>
  <div class="coach-mode-seg" id="coach-mode-seg" role="group" aria-label="Viewer mode">
    <button type="button" id="study-link">Fight Study</button>
    <button type="button" class="is-active" aria-pressed="true" disabled>Full Replay</button>
  </div>
  <button id="round-eyes" hidden>Your eyes</button>
  <button id="round-pov" hidden>Killer's eyes</button>
  <div class="coach-hdr-right">
    <button type="button" id="coach-share-btn" hidden>Share</button>
    <details class="hdr-more" id="tools-menu"><summary>Tools ▾</summary><div class="hdr-pop">
      <div class="hdr-tools-grid">
        <button id="btn-punch" class="obs-btn" aria-pressed="true" hidden>Aim punch</button>
        <button id="btn-xray" class="obs-btn" aria-pressed="true" hidden title="Toggle X-ray outlines (X)">X-ray</button>
        <button id="btn-radar" class="obs-btn" aria-pressed="false" hidden title="Toggle tactical radar (M)">Radar</button>
        <button id="btn-pip" class="obs-btn" aria-pressed="false" hidden title="Toggle enemy picture-in-picture (P)">Enemy PiP</button>
        <button id="btn-intel" class="obs-btn" aria-pressed="false" hidden title="Toggle fight intel (I)">Intel</button>
        <button id="btn-quiz" class="obs-btn" aria-pressed="false" hidden title="Pause 2 s before a fight and read the clues first (Q)">Quiz me</button>
        <button id="btn-flash-lab" class="obs-btn" aria-pressed="false" hidden title="Grade your flashes and test 3D bounce trajectories (F)">Flash Lab</button>
        <button id="btn-audio" class="obs-btn" aria-pressed="false" hidden title="Toggle stereo footsteps, shots, and hit cues (A)">Sound</button>
      </div>
      <div class="hdr-sep"></div>
      <label class="muted">Follow <select id="follow"></select></label>
      <label class="muted"><input type="checkbox" id="names" checked> Names</label>
      <label class="muted"><input type="checkbox" id="calls" checked> Callouts</label>
      <a id="flat" class="muted" href="#" hidden>2D map</a>
    </div></details>
    <button id="mode" hidden>Full round</button>
  </div>
</header>
<dialog id="round-picker" aria-label="Local demos and rounds">
  <form method="dialog"><strong>Rounds</strong><button>Close</button></form>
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
    <section id="obs-intel" hidden aria-label="Fight intel"></section>
    <section id="flash-panel" hidden aria-label="Flash Lab and Grader"></section>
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
    <div id="namer">
      <div id="place-level" role="group" aria-label="What to name"><button type="button" data-level="region" aria-pressed="true">Big regions</button><button type="button" data-level="piece" aria-pressed="false">Small pieces</button><button type="button" data-level="callout" aria-pressed="false">Proposed</button></div>
      <div id="callout-level" role="group" aria-label="Which proposed callouts" hidden><button type="button" data-sub="swaths" aria-pressed="true">Swaths</button><button type="button" data-sub="fights" aria-pressed="false">Fight spaces</button><button type="button" data-sub="spots" aria-pressed="false">Spots</button></div>
      <form id="namer-form" hidden><i id="namer-chip"></i><input id="namer-name" list="place-options" maxlength="60" autocomplete="off" autocapitalize="words" enterkeyhint="done" aria-label="Name for this place"><button type="button" id="namer-accept" hidden>Accept</button><button type="button" id="namer-save">Save</button><button type="button" id="namer-skip">Skip</button><button type="button" id="namer-close" aria-label="Close">✕</button></form>
      <div id="namer-more"><button type="button" id="namer-cut" hidden>Cut a part out</button><button type="button" id="namer-back" hidden>Put its squares back</button></div>
      <p id="namer-hint" class="muted"></p>
      <datalist id="place-options"></datalist>
    </div></div>
  <aside>
    <button id="places-toggle" aria-label="Show or hide the list of places"></button>
    <section id="places">
      <h2>Places on this map</h2>
      <p id="place-count"></p>
      <div id="place-list"></div>
      <label class="muted">Hide everything above this height <input type="range" id="place-cut"></label>
      <p id="place-saved" class="muted" aria-live="polite"></p>
      <button id="place-copy">Copy</button>
      <textarea id="place-json" readonly aria-label="Your names as JSON"></textarea>
    </section>
    <div id="round-box"><h2>This round</h2>
    <div id="feed"></div></div>
    <details class="key muted"><summary>Shortcuts</summary>
      Drag to turn, right-drag to move, scroll to zoom. Space plays, ← → (or J/K) switch clips or jump 5 s, comma and period step 0.1 s. Press G for auto-play reel, L to loop, E to flip Your eyes / Killer's eyes, V for half speed, X for X-ray, M for radar, P for enemy PiP, I for intel, Q for quiz mode, <span id="flash-keys" hidden>F for Flash Lab, T to throw a preview flash,</span> and A for stereo sound.<br><br>
      <span id="about-map">Map geometry streams directly from your installed private map package.</span>
    </details>
  </aside>
</div>
<p id="aimline" hidden aria-live="polite"></p>
<nav id="moment-nav" aria-label="Key moments" hidden>
  <div id="moment-filters" role="group" aria-label="Filter clips" hidden></div>
  <div id="moment-strip" role="list" aria-label="Clips"></div>
  <div id="moment-controls"><button id="prev" title="Previous clip (J or ←)">Prev</button><button id="clip" title="Play or pause slow-mo clip (Space)">Replay slow</button><button id="next" title="Next clip (K or →)">Next</button><button id="eyes" aria-pressed="false" title="Toggle Your eyes (E)">Your eyes</button><button id="moment-pov" aria-pressed="false" hidden title="Toggle Killer's eyes (E)">Killer's eyes</button><button id="reel" aria-pressed="false" title="Auto-advance through clips (G)">Auto-reel</button><button id="loop-clip" aria-pressed="false" title="Loop this clip (L)">Loop</button><label id="slow-wrap" hidden><input type="checkbox" id="slow"> Full slow-mo (V)</label><button id="all" hidden>Show all</button><button id="m-step-back" hidden>−0.1s</button><button id="m-step-fwd" hidden>+0.1s</button></div>
</nav>
<div id="bar">
  <button id="play" title="Play or pause">▶</button>
  <button id="rw3" title="Rewind 3 seconds">−3s</button>
  <button id="step-back" title="Step back 0.1 seconds">−0.1s</button>
  <button id="step-fwd" title="Step forward 0.1 seconds">+0.1s</button>
  <select id="speed" aria-label="Speed"><option value="0.25">0.25×</option><option value="0.5">0.5×</option><option value="1" selected>1×</option><option value="2">2×</option><option value="4">4×</option></select>
  <div id="seek-wrap"><input type="range" id="seek" min="0" max="100" step="0.05" value="0" aria-label="Time"><div id="seek-pins"></div></div>
  <span id="clock">0:00</span>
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
  initialMode = null,
  initialRound = null,
  initialTimeSec = null,
  initialClipIndex = null,
  initialLens = null,
  initialThrowId = null,
  gameId = 'valorant',
  localNodeUrl = null,
  onBack,
  onShareClip = null,
  onSelectRecording = null,
  onRecordingChanged = null,
}) {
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
    const activeGame = gameId === 'csgo' ? csgo : gameId === 'cs2' ? cs2 : valorant;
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

    const opening = createOpeningDialog(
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
    const studyBtn = rootEl.querySelector('#study-link');
    if (studyBtn) {
      studyBtn.hidden = !matchId || isSourceGame;
      studyBtn.onclick = () => {
        setViewerMode('study');
        viewerModeRef.current = 'study';
        controllerRef.current?.setViewerMode?.('study');
      };
    }

    const shareBtn = rootEl.querySelector('#coach-share-btn');
    if (shareBtn && matchId && typeof onShareClipRef.current === 'function') {
      shareBtn.hidden = false;
      shareBtn.onclick = async () => {
        const prev = shareBtn.textContent;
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
          const url = typeof result === 'object' ? result?.url : '';
          if (copied) {
            shareBtn.textContent = 'Link copied!';
          } else if (url) {
            window.prompt('Copy public replay link', url);
            shareBtn.textContent = 'Link ready';
          } else {
            shareBtn.textContent = 'Copy failed';
          }
        } catch {
          shareBtn.textContent = 'Copy failed';
        } finally {
          shareBtn.disabled = false;
          setTimeout(() => {
            if (shareBtn.isConnected) shareBtn.textContent = prev;
          }, 2200);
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
      qs.set('round', String(startRound));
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

    const controller = runViewer(activeGame, opening, {
      query: qs.toString(),
      rootEl,
      onBack: () => onBackRef.current?.(),
      onShare: onShareClipRef.current ? (ctx) => onShareClipRef.current?.(ctx) : undefined,
      onSelectRecording: onSelectRecordingRef.current ? (row) => onSelectRecordingRef.current?.(row) : undefined,
      onRecordingChanged: onRecordingChangedRef.current ? (row) => onRecordingChangedRef.current?.(row) : undefined,
      onOpenStudy: () => {
        if (isSourceGame) return;
        setViewerMode('study');
        viewerModeRef.current = 'study';
        controllerRef.current?.setViewerMode?.('study');
      },
      onToggleFullTools: () => {
        setViewerMode('round');
        viewerModeRef.current = 'round';
        controllerRef.current?.setViewerMode?.('round');
      },
    });
    controllerRef.current = controller;

    return () => {
      controllerRef.current = null;
      opening?.finish();
      controller?.();
      rootEl.innerHTML = '';
    };
  }, [matchId, mapKey, gameId, localNodeUrl, initialThrowId, shareToken, retryNonce]);

  return <div ref={rootRef} className="coach-engine-root" />;
}
