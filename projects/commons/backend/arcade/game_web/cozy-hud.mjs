// Cozy Wabi live performance & network telemetry overlay for Cozy Arcade shooters.
// Zero work when hidden: no DOM writes, no canvas draws, and no rAF loop until toggled on.

export const HUD_POSITIONS = Object.freeze(['top-right', 'top-left', 'bottom-right', 'bottom-left']);
export const SPARKLINE_WIDTH = 160;
export const SPARKLINE_HEIGHT = 36;

const SPARKLINE_MAX_MS = 50;
const BUDGET_60_MS = 16.7;
const BUDGET_30_MS = 33.3;
const MAX_FRAME_DELTA_MS = 2000;
const VALID_TIERS = new Set(['high', 'balanced', 'performance']);

const STYLES = `
:host {
  all: initial;
  position: fixed;
  z-index: 2147483001;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
  color: #f2eadb;
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, 'Courier New', monospace;
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
}
:host([hidden]) {
  display: none !important;
}
.hud-shell {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 6px 10px;
  border-radius: 9px;
  border: 1px solid rgba(242, 234, 219, 0.16);
  background: rgba(37, 29, 27, 0.86);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  box-shadow: 0 8px 20px rgba(21, 15, 12, 0.36);
  color: #f2eadb;
  font-size: 12px;
  white-space: nowrap;
}
.hud-pill {
  display: flex;
  align-items: baseline;
  gap: 10px;
}
.hud-group {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
}
.hud-group[hidden],
.hud-item[hidden],
.hud-badge[hidden],
.hud-section[hidden],
.hud-expanded[hidden],
.hud-waiting[hidden],
.hud-metric[hidden] {
  display: none !important;
}
.hud-fps {
  font-size: 13px;
  font-weight: 700;
  color: #f2eadb;
}
.hud-val {
  font-size: 12px;
  font-weight: 600;
  color: #f2eadb;
}
.hud-sub {
  font-size: 11px;
  font-weight: 500;
  color: #cbb9a2;
}
.hud-unit {
  font-size: 9.5px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: #b8a68e;
}
.hud-unit-ms {
  font-size: 10px;
  font-weight: 500;
  color: #b8a68e;
}
.hud-low {
  margin-left: 3px;
  font-size: 11px;
  color: #cbb9a2;
}
.hud-low[data-tone="warn"] {
  color: #f0c477;
}
.hud-low[data-tone="bad"] {
  color: #f7a18e;
}
.hud-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 9.5px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  line-height: 1.3;
  background: rgba(242, 234, 219, 0.11);
  color: #f2eadb;
}
.hud-badge[data-transport="wt"] {
  background: rgba(105, 117, 90, 0.36);
  color: #d8dec9;
}
.hud-badge[data-transport="ws"] {
  background: rgba(211, 145, 85, 0.28);
  color: #f0c477;
}
.hud-waiting {
  font-size: 10px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: #b8a68e;
}
.hud-expanded {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding-top: 7px;
  border-top: 1px solid rgba(242, 234, 219, 0.12);
}
.hud-section {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.hud-spark-wrap {
  display: flex;
  align-items: flex-end;
  gap: 12px;
}
.hud-spark-col {
  display: flex;
  flex-direction: column;
  gap: 3px;
  width: ${SPARKLINE_WIDTH}px;
  flex: none;
}
.hud-spark-stats {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 10.5px;
  color: #cbb9a2;
}
.hud-spark-stat {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
}
.hud-spark-canvas {
  display: block;
  width: ${SPARKLINE_WIDTH}px;
  height: ${SPARKLINE_HEIGHT}px;
  border-radius: 4px;
  background: rgba(21, 15, 12, 0.62);
}
.hud-kv-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 12px;
}
.hud-metric {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
}
.hud-tier[data-tier="high"] {
  color: #b5c39f;
}
.hud-tier[data-tier="balanced"] {
  color: #f2eadb;
}
.hud-tier[data-tier="performance"] {
  color: #f0c477;
}
.hud-shader[data-state="compiling"] {
  color: #f0c477;
}
.hud-shader[data-state="warm"] {
  color: #b5c39f;
}
.hud-drop[data-warn="true"] {
  color: #f7a18e;
}
`;

function resolveSource(source) {
  if (typeof source === 'function') {
    try {
      return source();
    } catch {
      return null;
    }
  }
  return source ?? null;
}

function finitePos(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function finiteNonNeg(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function formatCount(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function normalizePosition(position) {
  return HUD_POSITIONS.includes(position) ? position : 'top-right';
}

function applyPosition(host, position) {
  const pos = normalizePosition(position);
  host.style.top = pos.startsWith('top') ? 'calc(12px + env(safe-area-inset-top, 0px))' : 'auto';
  host.style.bottom = pos.startsWith('bottom') ? 'calc(12px + env(safe-area-inset-bottom, 0px))' : 'auto';
  host.style.right = pos.endsWith('right') ? 'calc(12px + env(safe-area-inset-right, 0px))' : 'auto';
  host.style.left = pos.endsWith('left') ? 'calc(12px + env(safe-area-inset-left, 0px))' : 'auto';
}

function normalizeUpscaler(raw) {
  if (!raw) return null;
  const val = typeof raw === 'object' ? raw.mode : raw;
  if (typeof val !== 'string') return null;
  const low = val.trim().toLowerCase();
  if (low === 'sgsr' || low === 'sgsr1') return 'SGSR';
  if (low === 'cas') return 'CAS';
  if (low === 'drs') return 'DRS';
  return null;
}

function formatShaderInfo(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? { text: trimmed, state: trimmed.toLowerCase().includes('compil') ? 'compiling' : 'warm' } : null;
  }
  if (typeof raw !== 'object') return null;
  const compiling = finiteNonNeg(raw.compiling);
  const hits = finiteNonNeg(raw.hits);
  const misses = finiteNonNeg(raw.misses);
  const cached = finiteNonNeg(raw.cached);
  const compiled = finiteNonNeg(raw.compiled);
  const total = finitePos(raw.total);
  const hitRate = finiteNonNeg(raw.hitRate);
  const status = typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim() : null;

  if (compiling !== null && compiling > 0) {
    const parts = [];
    if (hits !== null) parts.push(`${formatCount(hits)} hit`);
    parts.push(`${formatCount(compiling)} compiling`);
    return { text: parts.join(' '), state: 'compiling' };
  }
  if (hits !== null && misses !== null) {
    if (misses === 0) return { text: `${formatCount(hits)} hit`, state: 'warm' };
    return { text: `${formatCount(hits)} hit ${formatCount(misses)} compile`, state: 'neutral' };
  }
  if (cached !== null && total !== null) {
    return { text: `${formatCount(cached)}/${formatCount(total)} cached`, state: cached >= total ? 'warm' : 'neutral' };
  }
  if (hits !== null) {
    return { text: `${formatCount(hits)} hit`, state: 'warm' };
  }
  if (compiled !== null) {
    return { text: `${formatCount(compiled)} compiled`, state: 'neutral' };
  }
  if (hitRate !== null) {
    const pct = hitRate <= 1 ? Math.round(hitRate * 100) : Math.round(hitRate);
    return { text: `${pct}% hit`, state: pct >= 90 ? 'warm' : 'neutral' };
  }
  if (status) {
    return { text: status, state: status.toLowerCase().includes('compil') ? 'compiling' : 'warm' };
  }
  return null;
}

function isEditableTarget(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target.isContentEditable);
}

function matchesHotkey(event, hotkey) {
  if (!hotkey || !event || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return false;
  if (isEditableTarget(event.target)) return false;
  if (event.key === hotkey || event.code === hotkey) return true;
  if (typeof event.key === 'string' && hotkey.length === 1) {
    return event.key.toLowerCase() === hotkey.toLowerCase();
  }
  return false;
}

function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

function setHidden(el, hidden) {
  if (el.hidden !== hidden) el.hidden = hidden;
}

function setData(el, key, value) {
  if (value === null || value === undefined || value === '') {
    if (key in el.dataset) delete el.dataset[key];
  } else if (el.dataset[key] !== value) {
    el.dataset[key] = value;
  }
}

export function createCozyHud({
  perf = undefined,
  quality = null,
  relay = null,
  drs = null,
  upscaler = null,
  shaders = null,
  canvas = null,
  rtt = null,
  hotkey = 'F3',
  position = 'top-right',
  initialVisible = false,
  root = null,
  doc = globalThis.document,
  win = globalThis.window,
  updateIntervalMs = 200,
} = {}) {
  let destroyed = false;
  let visible = false;
  let mode = initialVisible === 'expanded' ? 'expanded' : 'compact';
  let mounted = false;
  let rafId = 0;
  let lastRafTs = 0;
  let lastTextUpdateTs = 0;

  // Fixed zero-allocation ring buffer for the 160x36 frame-time sparkline.
  const sparkRing = new Float32Array(SPARKLINE_WIDTH);
  let sparkWrite = 0;
  let sparkCount = 0;

  let host = null;
  let refs = null;

  function resolvePerf() {
    if (perf === null) return null;
    if (perf === undefined) return globalThis.__cozyPerf ?? null;
    return resolveSource(perf);
  }

  function readPerfSnapshot() {
    const src = resolvePerf();
    if (!src) return null;
    try {
      return typeof src.snapshot === 'function' ? src.snapshot() : src;
    } catch {
      return null;
    }
  }

  function readQualityInfo() {
    const q = resolveSource(quality);
    const drsObj = resolveSource(drs) ?? (q && typeof q === 'object' ? resolveSource(q.drs) : null);
    const drsScale = finitePos(drsObj?.scale) ?? finitePos(q?.drsScale);

    let tier = null;
    if (q && typeof q === 'object') {
      if (typeof q.tier === 'string' && VALID_TIERS.has(q.tier)) {
        tier = q.tier;
      } else if (typeof q.resolved === 'function') {
        try {
          const spec = q.resolved();
          if (spec && typeof spec.id === 'string' && VALID_TIERS.has(spec.id)) tier = spec.id;
        } catch { /* ignore */ }
      }
    }

    let width = finitePos(q?.width);
    let height = finitePos(q?.height);
    let renderScale = finitePos(q?.renderScale) ?? finitePos(q?.scale);
    let sized = null;

    const targetCanvas = resolveSource(canvas) ?? q?.canvas ?? null;
    if ((width === null || height === null) && targetCanvas) {
      width = finitePos(targetCanvas.width);
      height = finitePos(targetCanvas.height);
    }

    if ((width === null || height === null || renderScale === null) && typeof q?.sizeFor === 'function') {
      const cw = finitePos(win?.innerWidth);
      const ch = finitePos(win?.innerHeight);
      if (cw !== null && ch !== null) {
        try {
          const dpr = finitePos(win?.devicePixelRatio) ?? 1;
          sized = q.sizeFor(cw, ch, dpr, drsScale !== null ? { scaleOverride: drsScale } : {});
          if (width === null && height === null) {
            width = finitePos(sized?.width);
            height = finitePos(sized?.height);
          }
          if (renderScale === null) renderScale = finitePos(sized?.renderScale);
          if (tier === null && typeof sized?.tier === 'string' && VALID_TIERS.has(sized.tier)) tier = sized.tier;
        } catch { /* ignore */ }
      }
    }

    const up = normalizeUpscaler(resolveSource(upscaler))
      ?? normalizeUpscaler(q?.upscaler)
      ?? normalizeUpscaler(q?.upscaleMode)
      ?? (q?.sgsr === true ? 'SGSR' : null)
      ?? (q?.cas === true ? 'CAS' : null);

    let scaleBadge = null;
    const effectiveScale = drsScale ?? renderScale;
    if (up) {
      scaleBadge = effectiveScale !== null ? `${up} ${Math.round(effectiveScale * 100)}%` : up;
    } else if (drsScale !== null) {
      scaleBadge = `DRS ${Math.round(drsScale * 100)}%`;
    } else if (renderScale !== null && renderScale < 0.995) {
      scaleBadge = `${Math.round(renderScale * 100)}%`;
    }

    const shaderRaw = resolveSource(shaders) ?? (q && typeof q === 'object' ? resolveSource(q.shaders) : null);

    return { tier, width, height, scaleBadge, shaderRaw };
  }

  function readRelayInfo() {
    const r = resolveSource(relay);
    if (!r) return null;
    let st = null;
    try {
      st = typeof r.stats === 'function' ? r.stats() : r;
    } catch {
      return null;
    }
    if (!st || typeof st !== 'object') return null;

    const rawTransport = st.transport ?? r.transport ?? null;
    const transport = rawTransport === 'wt' || rawTransport === 'ws' ? rawTransport : null;
    const rttMs = finiteNonNeg(resolveSource(rtt))
      ?? finiteNonNeg(st.rttMs)
      ?? finiteNonNeg(r.rttMs)
      ?? finiteNonNeg(typeof r.rtt === 'function' ? r.rtt() : r.rtt);

    const datagramsSent = finiteNonNeg(st.datagramsSent);
    const datagramsReceived = finiteNonNeg(st.datagramsReceived);
    const explicitSpills = finiteNonNeg(st.uniSpills);
    const spillsSent = finiteNonNeg(st.uniSpillsSent);
    const spillsRecv = finiteNonNeg(st.uniSpillsReceived);
    const uniSpills = explicitSpills !== null
      ? explicitSpills
      : (spillsSent !== null || spillsRecv !== null ? (spillsSent ?? 0) + (spillsRecv ?? 0) : null);
    const droppedSend = finiteNonNeg(st.droppedSend);

    return { transport, rttMs, datagramsSent, datagramsReceived, uniSpills, droppedSend };
  }

  function mountHost() {
    if (mounted || !doc) return false;
    const parent = root || doc.body || doc.documentElement;
    if (!parent) return false;

    host = doc.createElement('div');
    host.className = 'cozy-hud-host';
    host.setAttribute('data-cozy-hud', 'true');
    host.setAttribute('aria-live', 'off');
    host.setAttribute('aria-hidden', 'true');
    host.hidden = true;
    applyPosition(host, position);

    const container = typeof host.attachShadow === 'function'
      ? host.attachShadow({ mode: 'open' })
      : host;

    const style = doc.createElement('style');
    style.textContent = STYLES;

    const el = (tag, className, text = '') => {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text) node.textContent = text;
      return node;
    };

    const shell = el('div', 'hud-shell');
    const pill = el('div', 'hud-pill');

    // Compact: FPS + 1% low
    const fpsGroup = el('span', 'hud-group');
    const fpsVal = el('span', 'hud-fps');
    const fpsUnit = el('span', 'hud-unit', 'FPS');
    const lowWrap = el('span', 'hud-group hud-low');
    const lowUnit = el('span', 'hud-unit', '1%');
    const lowVal = el('span', '');
    lowWrap.append(lowUnit, lowVal);
    fpsGroup.append(fpsVal, fpsUnit, lowWrap);

    // Compact: frame ms
    const msGroup = el('span', 'hud-group');
    const msVal = el('span', 'hud-val');
    const msUnit = el('span', 'hud-unit-ms', 'ms');
    msGroup.append(msVal, msUnit);

    // Compact: resolution + SGSR/DRS scale badge
    const resGroup = el('span', 'hud-group');
    const resVal = el('span', 'hud-sub');
    const scaleBadge = el('span', 'hud-badge');
    resGroup.append(resVal, scaleBadge);

    // Compact: transport badge + RTT
    const netGroup = el('span', 'hud-group');
    const transportBadge = el('span', 'hud-badge');
    const rttVal = el('span', 'hud-sub');
    netGroup.append(transportBadge, rttVal);

    // Fallback when HUD is visible before any telemetry source has samples
    const waitingEl = el('span', 'hud-waiting', 'HUD');

    pill.append(fpsGroup, msGroup, resGroup, netGroup, waitingEl);

    // Expanded panel
    const expanded = el('div', 'hud-expanded');
    expanded.hidden = true;

    // Sparkline section (160x36 canvas with side stats so layout stays tight and balanced)
    const sparkSection = el('div', 'hud-section');
    const sparkWrap = el('div', 'hud-spark-wrap');
    const sparkCol = el('div', 'hud-spark-col');
    const sparkTitle = el('span', 'hud-unit', 'Frame time');
    const sparkCanvas = el('canvas', 'hud-spark-canvas');
    sparkCanvas.width = SPARKLINE_WIDTH;
    sparkCanvas.height = SPARKLINE_HEIGHT;
    sparkCol.append(sparkTitle, sparkCanvas);
    const sparkStats = el('div', 'hud-spark-stats');
    const sparkP99 = el('span', 'hud-item hud-spark-stat');
    const sparkP99Val = el('span', 'hud-sub');
    sparkP99.append(el('span', 'hud-unit', 'p99'), sparkP99Val);
    const sparkMax = el('span', 'hud-item hud-spark-stat');
    const sparkMaxVal = el('span', 'hud-sub');
    sparkMax.append(el('span', 'hud-unit', 'max'), sparkMaxVal);
    sparkStats.append(sparkP99, sparkMax);
    sparkWrap.append(sparkCol, sparkStats);
    sparkSection.append(sparkWrap);

    // Graphics & shader cache row
    const gfxSection = el('div', 'hud-section');
    const gfxRow = el('div', 'hud-kv-row');
    const tierMetric = el('span', 'hud-metric');
    const tierVal = el('span', 'hud-sub hud-tier');
    tierMetric.append(el('span', 'hud-unit', 'GPU'), tierVal);
    const shaderMetric = el('span', 'hud-metric');
    const shaderVal = el('span', 'hud-sub hud-shader');
    shaderMetric.append(el('span', 'hud-unit', 'Shaders'), shaderVal);
    gfxRow.append(tierMetric, shaderMetric);
    gfxSection.append(gfxRow);

    // Relay stats row
    const relaySection = el('div', 'hud-section');
    const relayRow = el('div', 'hud-kv-row');
    const txMetric = el('span', 'hud-metric');
    const txVal = el('span', 'hud-sub');
    txMetric.append(el('span', 'hud-unit', 'TX'), txVal);
    const rxMetric = el('span', 'hud-metric');
    const rxVal = el('span', 'hud-sub');
    rxMetric.append(el('span', 'hud-unit', 'RX'), rxVal);
    const spillMetric = el('span', 'hud-metric');
    const spillVal = el('span', 'hud-sub');
    spillMetric.append(el('span', 'hud-unit', 'Spills'), spillVal);
    const dropMetric = el('span', 'hud-metric');
    const dropVal = el('span', 'hud-sub hud-drop');
    dropMetric.append(el('span', 'hud-unit', 'Drop'), dropVal);
    relayRow.append(txMetric, rxMetric, spillMetric, dropMetric);
    relaySection.append(relayRow);

    expanded.append(sparkSection, gfxSection, relaySection);
    shell.append(pill, expanded);
    container.append(style, shell);

    refs = {
      shell,
      fpsGroup,
      fpsVal,
      lowWrap,
      lowVal,
      msGroup,
      msVal,
      resGroup,
      resVal,
      scaleBadge,
      netGroup,
      transportBadge,
      rttVal,
      waitingEl,
      expanded,
      sparkSection,
      sparkStats,
      sparkP99,
      sparkP99Val,
      sparkMax,
      sparkMaxVal,
      sparkCanvas,
      gfxSection,
      tierMetric,
      tierVal,
      shaderMetric,
      shaderVal,
      relaySection,
      txMetric,
      txVal,
      rxMetric,
      rxVal,
      spillMetric,
      spillVal,
      dropMetric,
      dropVal,
    };

    placeHost();
    mounted = true;
    return true;
  }

  function placeHost() {
    if (!host || !doc) return;
    const defaultHome = root || doc.body || doc.documentElement;
    if (!defaultHome) return;
    const full = doc.fullscreenElement;
    const isMedia = full && typeof full.matches === 'function' && full.matches('canvas, video, iframe');
    const home = full && !isMedia && !full.contains(defaultHome) ? full : defaultHome;
    if (host.parentNode !== home) home.appendChild(host);
  }

  function drawSparkline(externalSamples = null) {
    if (!refs) return false;
    const useExternal = externalSamples && externalSamples.length > 0;
    const count = useExternal ? Math.min(SPARKLINE_WIDTH, externalSamples.length) : sparkCount;
    setHidden(refs.sparkSection, count === 0);
    if (count === 0) return false;

    const canvasEl = refs.sparkCanvas;
    let ctx = null;
    try {
      ctx = canvasEl.getContext('2d');
    } catch {
      return false;
    }
    if (!ctx) return false;

    const dpr = Math.min(Math.max(1, finitePos(win?.devicePixelRatio) ?? 1), 2);
    const targetW = Math.round(SPARKLINE_WIDTH * dpr);
    const targetH = Math.round(SPARKLINE_HEIGHT * dpr);
    if (canvasEl.width !== targetW || canvasEl.height !== targetH) {
      canvasEl.width = targetW;
      canvasEl.height = targetH;
    }

    if (typeof ctx.setTransform === 'function') {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    const w = SPARKLINE_WIDTH;
    const h = SPARKLINE_HEIGHT;
    const labelGutter = 18;
    const plotW = w - labelGutter;
    const padTop = 3;
    const padBottom = 2;
    const usableH = h - padTop - padBottom;
    const yFor = (ms) => {
      const clamped = Math.min(SPARKLINE_MAX_MS, Math.max(0, ms));
      return h - padBottom - (clamped / SPARKLINE_MAX_MS) * usableH;
    };

    ctx.clearRect(0, 0, w, h);

    // 16.7 ms and 33.3 ms horizontal budget reference lines across plot area.
    const y16 = Math.round(yFor(BUDGET_60_MS)) + 0.5;
    const y33 = Math.round(yFor(BUDGET_30_MS)) + 0.5;
    if (typeof ctx.setLineDash === 'function') ctx.setLineDash([2, 2]);
    ctx.lineWidth = 1;

    ctx.strokeStyle = 'rgba(181, 195, 159, 0.34)';
    ctx.beginPath();
    ctx.moveTo(0, y16);
    ctx.lineTo(plotW, y16);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(240, 196, 119, 0.38)';
    ctx.beginPath();
    ctx.moveTo(0, y33);
    ctx.lineTo(plotW, y33);
    ctx.stroke();

    if (typeof ctx.setLineDash === 'function') ctx.setLineDash([]);

    // Non-overlapping right-gutter ms reference markers.
    ctx.font = '8px ui-monospace, Menlo, Consolas, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(240, 196, 119, 0.72)';
    ctx.fillText('33', w - 3, y33);
    ctx.fillStyle = 'rgba(181, 195, 159, 0.68)';
    ctx.fillText('16', w - 3, y16);

    const drawCount = Math.min(plotW, count);
    const sampleAt = (i) => {
      if (useExternal) {
        const start = externalSamples.length - drawCount;
        return externalSamples[start + i];
      }
      const start = (sparkWrite - drawCount + SPARKLINE_WIDTH) % SPARKLINE_WIDTH;
      return sparkRing[(start + i) % SPARKLINE_WIDTH];
    };

    const startX = plotW - drawCount;

    if (drawCount === 1) {
      const v = sampleAt(0);
      const x = plotW - 2;
      const y = yFor(v);
      ctx.fillStyle = v > BUDGET_30_MS ? '#f7a18e' : v > BUDGET_60_MS ? '#f0c477' : '#b5c39f';
      ctx.fillRect(Math.round(x) - 1, Math.round(y) - 1, 3, 3);
      return true;
    }

    // Straight segments colored by frame-budget band.
    for (let i = 1; i < drawCount; i += 1) {
      const prev = sampleAt(i - 1);
      const curr = sampleAt(i);
      const peak = Math.max(prev, curr);
      ctx.strokeStyle = peak > BUDGET_30_MS ? '#f7a18e' : peak > BUDGET_60_MS ? '#f0c477' : '#b5c39f';
      ctx.lineWidth = peak > BUDGET_60_MS ? 1.5 : 1.25;
      ctx.beginPath();
      ctx.moveTo(startX + i - 1 + 0.5, yFor(prev));
      ctx.lineTo(startX + i + 0.5, yFor(curr));
      ctx.stroke();
    }

    // Crisp square marks on hitch spikes (> 16.7 ms) so stutters stand out cleanly.
    for (let i = 0; i < drawCount; i += 1) {
      const v = sampleAt(i);
      if (v <= BUDGET_60_MS) continue;
      const x = startX + i + 0.5;
      const y = yFor(v);
      ctx.fillStyle = v > BUDGET_30_MS ? '#f7a18e' : '#f0c477';
      ctx.fillRect(Math.round(x) - 1, Math.round(y) - 1, 3, 3);
    }

    return true;
  }

  function renderText() {
    if (!visible || !refs) return;

    const snap = readPerfSnapshot();
    const qInfo = readQualityInfo();
    const rInfo = readRelayInfo();

    let hasAnyCompact = false;

    // 1. FPS + 1% low
    const avgFps = finitePos(snap?.avgFps);
    const lowFps = finitePos(snap?.onePctLowFps);
    if (avgFps !== null) {
      setHidden(refs.fpsGroup, false);
      setText(refs.fpsVal, String(Math.round(avgFps)));
      hasAnyCompact = true;
      if (lowFps !== null) {
        setHidden(refs.lowWrap, false);
        setText(refs.lowVal, String(Math.round(lowFps)));
        const tone = lowFps < 25 ? 'bad' : lowFps < 45 ? 'warn' : '';
        setData(refs.lowWrap, 'tone', tone);
      } else {
        setHidden(refs.lowWrap, true);
      }
    } else {
      setHidden(refs.fpsGroup, true);
    }

    // 2. Frame ms
    const frameMs = finitePos(snap?.avgMs) ?? finitePos(snap?.p50Ms);
    if (frameMs !== null) {
      setHidden(refs.msGroup, false);
      setText(refs.msVal, frameMs.toFixed(1));
      hasAnyCompact = true;
    } else {
      setHidden(refs.msGroup, true);
    }

    // 3. Resolution & SGSR/DRS scale badge
    const hasRes = qInfo.width !== null && qInfo.height !== null;
    const hasScale = Boolean(qInfo.scaleBadge);
    setHidden(refs.resGroup, !hasRes && !hasScale);
    if (hasRes) {
      setHidden(refs.resVal, false);
      setText(refs.resVal, `${Math.round(qInfo.width)}×${Math.round(qInfo.height)}`);
      hasAnyCompact = true;
    } else {
      setHidden(refs.resVal, true);
    }
    if (hasScale) {
      setHidden(refs.scaleBadge, false);
      setText(refs.scaleBadge, qInfo.scaleBadge);
      hasAnyCompact = true;
    } else {
      setHidden(refs.scaleBadge, true);
    }

    // 4. Transport badge + RTT
    const hasTransport = Boolean(rInfo?.transport);
    const hasRtt = rInfo !== null && rInfo.rttMs !== null;
    setHidden(refs.netGroup, !hasTransport && !hasRtt);
    if (hasTransport) {
      setHidden(refs.transportBadge, false);
      setText(refs.transportBadge, rInfo.transport === 'wt' ? 'WT' : 'WS');
      setData(refs.transportBadge, 'transport', rInfo.transport);
      hasAnyCompact = true;
    } else {
      setHidden(refs.transportBadge, true);
    }
    if (hasRtt) {
      setHidden(refs.rttVal, false);
      setText(refs.rttVal, `${Math.round(rInfo.rttMs)} ms`);
      hasAnyCompact = true;
    } else {
      setHidden(refs.rttVal, true);
    }

    setHidden(refs.waitingEl, hasAnyCompact);

    // Expanded details
    const isExpanded = mode === 'expanded';
    setHidden(refs.expanded, !isExpanded);
    setData(refs.shell, 'mode', mode);
    if (!isExpanded) return;

    // Sparkline side stats (p99 / max) + canvas
    const p99Ms = finitePos(snap?.p99Ms);
    const maxMs = finitePos(snap?.maxMs);
    setHidden(refs.sparkStats, p99Ms === null && maxMs === null);
    if (p99Ms !== null) {
      setHidden(refs.sparkP99, false);
      setText(refs.sparkP99Val, `${p99Ms.toFixed(1)} ms`);
    } else {
      setHidden(refs.sparkP99, true);
    }
    if (maxMs !== null) {
      setHidden(refs.sparkMax, false);
      setText(refs.sparkMaxVal, `${maxMs.toFixed(1)} ms`);
    } else {
      setHidden(refs.sparkMax, true);
    }

    const externalFrames = Array.isArray(snap?.recentFrames) || ArrayBuffer.isView(snap?.recentFrames)
      ? snap.recentFrames
      : null;
    const hasSpark = drawSparkline(externalFrames);

    // GPU tier + shader cache indicator
    const hasTier = Boolean(qInfo.tier);
    const shaderInfo = formatShaderInfo(qInfo.shaderRaw ?? snap?.shaders ?? null);
    const hasShader = Boolean(shaderInfo);
    setHidden(refs.gfxSection, !hasTier && !hasShader);
    if (hasTier) {
      setHidden(refs.tierMetric, false);
      setText(refs.tierVal, qInfo.tier);
      setData(refs.tierVal, 'tier', qInfo.tier);
    } else {
      setHidden(refs.tierMetric, true);
    }
    if (hasShader) {
      setHidden(refs.shaderMetric, false);
      setText(refs.shaderVal, shaderInfo.text);
      setData(refs.shaderVal, 'state', shaderInfo.state);
    } else {
      setHidden(refs.shaderMetric, true);
    }

    // Relay stats
    const hasTx = rInfo !== null && rInfo.datagramsSent !== null;
    const hasRx = rInfo !== null && rInfo.datagramsReceived !== null;
    const hasSpills = rInfo !== null && rInfo.uniSpills !== null;
    const hasDrop = rInfo !== null && rInfo.droppedSend !== null;
    const hasRelayStats = hasTx || hasRx || hasSpills || hasDrop;
    setHidden(refs.relaySection, !hasRelayStats);

    if (hasTx) {
      setHidden(refs.txMetric, false);
      setText(refs.txVal, formatCount(rInfo.datagramsSent));
    } else {
      setHidden(refs.txMetric, true);
    }
    if (hasRx) {
      setHidden(refs.rxMetric, false);
      setText(refs.rxVal, formatCount(rInfo.datagramsReceived));
    } else {
      setHidden(refs.rxMetric, true);
    }
    if (hasSpills) {
      setHidden(refs.spillMetric, false);
      setText(refs.spillVal, formatCount(rInfo.uniSpills));
    } else {
      setHidden(refs.spillMetric, true);
    }
    if (hasDrop) {
      setHidden(refs.dropMetric, false);
      setText(refs.dropVal, formatCount(rInfo.droppedSend));
      setData(refs.dropVal, 'warn', rInfo.droppedSend > 0 ? 'true' : '');
    } else {
      setHidden(refs.dropMetric, true);
    }

    // If expanded has zero optional sections available, collapse the divider cleanly.
    if (!hasSpark && !hasTier && !hasShader && !hasRelayStats) {
      setHidden(refs.expanded, true);
    }
  }

  function pushSample(deltaMs) {
    if (!Number.isFinite(deltaMs) || deltaMs <= 0 || deltaMs > MAX_FRAME_DELTA_MS) return;
    sparkRing[sparkWrite] = deltaMs;
    sparkWrite = (sparkWrite + 1) % SPARKLINE_WIDTH;
    if (sparkCount < SPARKLINE_WIDTH) sparkCount += 1;
  }

  function stopLoop() {
    if (rafId && typeof win?.cancelAnimationFrame === 'function') {
      win.cancelAnimationFrame(rafId);
    }
    rafId = 0;
    lastRafTs = 0;
    lastTextUpdateTs = 0;
  }

  function onTick(ts) {
    if (!visible || destroyed) {
      rafId = 0;
      return;
    }
    if (lastRafTs > 0) {
      pushSample(ts - lastRafTs);
    }
    lastRafTs = ts;

    if (lastTextUpdateTs === 0 || ts - lastTextUpdateTs >= updateIntervalMs) {
      lastTextUpdateTs = ts;
      renderText();
    } else if (mode === 'expanded' && sparkCount > 0) {
      drawSparkline();
    }

    if (visible && !destroyed && typeof win?.requestAnimationFrame === 'function') {
      rafId = win.requestAnimationFrame(onTick);
    } else {
      rafId = 0;
    }
  }

  function startLoop() {
    if (rafId || !visible || destroyed || typeof win?.requestAnimationFrame !== 'function') return;
    lastRafTs = 0;
    lastTextUpdateTs = 0;
    rafId = win.requestAnimationFrame(onTick);
  }

  function show(nextMode) {
    if (destroyed) return false;
    if (nextMode === 'compact' || nextMode === 'expanded') {
      mode = nextMode;
    }
    if (!mounted && !mountHost()) return false;
    visible = true;
    placeHost();
    setHidden(host, false);
    renderText();
    startLoop();
    return true;
  }

  function hide() {
    if (destroyed) return false;
    visible = false;
    stopLoop();
    if (host) setHidden(host, true);
    return true;
  }

  function setMode(nextMode) {
    if (destroyed) return mode;
    if (nextMode !== 'compact' && nextMode !== 'expanded') return mode;
    mode = nextMode;
    if (visible) {
      renderText();
    }
    return mode;
  }

  function toggle() {
    if (destroyed) return false;
    if (!visible) {
      show('compact');
      return true;
    }
    if (mode === 'compact') {
      setMode('expanded');
      return true;
    }
    hide();
    return false;
  }

  function recordFrame(deltaMs) {
    if (destroyed) return;
    pushSample(deltaMs);
  }

  const onKeyDown = (event) => {
    if (destroyed || !matchesHotkey(event, hotkey)) return;
    event.preventDefault?.();
    toggle();
  };

  const onFullscreenChange = () => {
    if (destroyed || !visible || !mounted) return;
    placeHost();
  };

  if (hotkey && typeof win?.addEventListener === 'function') {
    win.addEventListener('keydown', onKeyDown);
  }
  if (typeof doc?.addEventListener === 'function') {
    doc.addEventListener('fullscreenchange', onFullscreenChange);
  }

  if (initialVisible === true || initialVisible === 'compact' || initialVisible === 'expanded') {
    show(initialVisible === 'expanded' ? 'expanded' : 'compact');
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    visible = false;
    stopLoop();
    if (hotkey && typeof win?.removeEventListener === 'function') {
      win.removeEventListener('keydown', onKeyDown);
    }
    if (typeof doc?.removeEventListener === 'function') {
      doc.removeEventListener('fullscreenchange', onFullscreenChange);
    }
    if (host?.parentNode) {
      host.parentNode.removeChild(host);
    }
    host = null;
    refs = null;
    mounted = false;
  }

  return {
    get visible() {
      return visible;
    },
    get mode() {
      return mode;
    },
    get element() {
      return host;
    },
    show,
    hide,
    toggle,
    setMode,
    recordFrame,
    render: renderText,
    destroy,
  };
}
