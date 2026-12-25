import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SPARKLINE_HEIGHT,
  SPARKLINE_WIDTH,
  createCozyHud,
} from '../../../backend/arcade/game_web/cozy-hud.mjs';
import { createCozyPerf } from '../../../backend/arcade/game_web/cozy-perf.mjs';
import { createDrsController, createQuality } from '../../../backend/arcade/game_web/cozy-quality.mjs';

function makeMock2dContext() {
  const calls = [];
  const ctx = {
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    setTransform: vi.fn((...args) => calls.push(['setTransform', ...args])),
    clearRect: vi.fn((...args) => calls.push(['clearRect', ...args])),
    setLineDash: vi.fn((dash) => calls.push(['setLineDash', dash])),
    beginPath: vi.fn(() => calls.push(['beginPath'])),
    moveTo: vi.fn((x, y) => calls.push(['moveTo', x, y])),
    lineTo: vi.fn((x, y) => calls.push(['lineTo', x, y])),
    stroke: vi.fn(() => calls.push(['stroke', ctx.strokeStyle, ctx.lineWidth])),
    fillRect: vi.fn((x, y, w, h) => calls.push(['fillRect', x, y, w, h, ctx.fillStyle])),
    fillText: vi.fn((text, x, y) => calls.push(['fillText', text, x, y])),
    calls,
  };
  return ctx;
}

function makeFakeWin() {
  const listeners = new Map();
  const rafQueue = new Map();
  let nextId = 1;
  const win = {
    innerWidth: 1920,
    innerHeight: 1080,
    devicePixelRatio: 1,
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) {
      listeners.get(name)?.delete(fn);
    },
    dispatch(name, event) {
      for (const fn of Array.from(listeners.get(name) || [])) fn(event);
    },
    requestAnimationFrame: vi.fn((cb) => {
      const id = nextId++;
      rafQueue.set(id, cb);
      return id;
    }),
    cancelAnimationFrame: vi.fn((id) => {
      rafQueue.delete(id);
    }),
    stepFrame(ts) {
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of entries) cb(ts);
    },
    pendingRafCount() {
      return rafQueue.size;
    },
  };
  return win;
}

function shadowOf(hud) {
  return hud.element?.shadowRoot || hud.element;
}

const activeHuds = [];

afterEach(() => {
  while (activeHuds.length) activeHuds.pop().destroy();
  document.body.innerHTML = '';
  delete globalThis.__cozyPerf;
  vi.restoreAllMocks();
});

describe('createCozyHud', () => {
  it('does strictly zero work when hidden: no DOM mount, no rAF, no telemetry reads', () => {
    const win = makeFakeWin();
    const perf = { snapshot: vi.fn(() => ({ avgFps: 120, avgMs: 8.3 })) };
    const quality = { resolved: vi.fn(() => ({ id: 'high' })), sizeFor: vi.fn(() => ({ width: 1920, height: 1080 })) };
    const relay = { stats: vi.fn(() => ({ transport: 'wt', datagramsSent: 10, datagramsReceived: 12, uniSpillsSent: 0, uniSpillsReceived: 0, droppedSend: 0 })) };

    const hud = createCozyHud({ perf, quality, relay, win, initialVisible: false });
    activeHuds.push(hud);

    expect(hud.visible).toBe(false);
    expect(hud.mode).toBe('compact');
    expect(hud.element).toBeNull();
    expect(document.querySelector('[data-cozy-hud]')).toBeNull();
    expect(win.requestAnimationFrame).not.toHaveBeenCalled();
    expect(perf.snapshot).not.toHaveBeenCalled();
    expect(quality.resolved).not.toHaveBeenCalled();
    expect(quality.sizeFor).not.toHaveBeenCalled();
    expect(relay.stats).not.toHaveBeenCalled();

    // Changing mode while hidden still does zero DOM or rAF work
    expect(hud.setMode('expanded')).toBe('expanded');
    expect(hud.element).toBeNull();
    expect(win.requestAnimationFrame).not.toHaveBeenCalled();
    expect(perf.snapshot).not.toHaveBeenCalled();

    // Show starts rAF and reads once; hide immediately cancels rAF and stops all reads
    hud.show('compact');
    expect(hud.visible).toBe(true);
    expect(win.pendingRafCount()).toBe(1);
    const snapCallsBeforeHide = perf.snapshot.mock.calls.length;
    const statsCallsBeforeHide = relay.stats.mock.calls.length;

    hud.hide();
    expect(hud.visible).toBe(false);
    expect(hud.element.hidden).toBe(true);
    expect(win.cancelAnimationFrame).toHaveBeenCalledTimes(1);
    expect(win.pendingRafCount()).toBe(0);

    win.stepFrame(1000);
    win.stepFrame(1500);
    expect(perf.snapshot.mock.calls.length).toBe(snapCallsBeforeHide);
    expect(relay.stats.mock.calls.length).toBe(statsCallsBeforeHide);
  });

  it('cycles hidden -> compact -> expanded -> hidden on F3 and ignores repeats, modifiers, and editable fields', () => {
    const win = makeFakeWin();
    const hud = createCozyHud({ perf: null, win });
    activeHuds.push(hud);

    const preventDefault = vi.fn();
    // Repeated keydown ignored
    win.dispatch('keydown', { key: 'F3', code: 'F3', repeat: true, preventDefault });
    expect(hud.visible).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();

    // Modifier combo ignored
    win.dispatch('keydown', { key: 'F3', code: 'F3', ctrlKey: true, preventDefault });
    expect(hud.visible).toBe(false);

    // Input target ignored
    win.dispatch('keydown', { key: 'F3', code: 'F3', target: { tagName: 'INPUT' }, preventDefault });
    expect(hud.visible).toBe(false);

    // 1st press -> compact
    win.dispatch('keydown', { key: 'F3', code: 'F3', preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(hud.visible).toBe(true);
    expect(hud.mode).toBe('compact');

    // 2nd press -> expanded
    win.dispatch('keydown', { key: 'F3', code: 'F3', preventDefault });
    expect(hud.visible).toBe(true);
    expect(hud.mode).toBe('expanded');

    // 3rd press -> hidden
    win.dispatch('keydown', { key: 'F3', code: 'F3', preventDefault });
    expect(hud.visible).toBe(false);
    expect(win.pendingRafCount()).toBe(0);
  });

  it('omits unmeasured fields instead of fabricating 0, and reveals 1% low once cozy-perf has 100 samples', () => {
    const win = makeFakeWin();
    const perf = createCozyPerf('mw2', { install: false });
    const hud = createCozyHud({ perf, win, initialVisible: true });
    activeHuds.push(hud);

    const root = shadowOf(hud);
    // Before any frame is recorded, FPS/ms/res/net are all hidden (never "0 FPS" or "0 ms")
    expect(root.querySelector('.hud-fps').closest('.hud-group').hidden).toBe(true);
    expect(root.querySelector('.hud-val').closest('.hud-group').hidden).toBe(true);
    expect(root.querySelector('.hud-waiting').hidden).toBe(false);

    // Record 50 frames -> avgFps and avgMs appear, 1% low remains hidden (< 100 samples)
    for (let i = 0; i < 50; i += 1) perf.recordFrame(10);
    hud.render();

    expect(root.querySelector('.hud-waiting').hidden).toBe(true);
    expect(root.querySelector('.hud-fps').textContent).toBe('100');
    expect(root.querySelector('.hud-low').hidden).toBe(true);
    expect(root.querySelector('.hud-val').textContent).toBe('10.0');

    // Record 50 more frames including a hitch -> 1% low appears
    for (let i = 0; i < 49; i += 1) perf.recordFrame(10);
    perf.recordFrame(25);
    hud.render();

    expect(root.querySelector('.hud-low').hidden).toBe(false);
    expect(root.querySelector('.hud-low').textContent).toContain('40');
    expect(root.querySelector('.hud-low').dataset.tone).toBe('warn');
  });

  it('renders resolution, SGSR/DRS scale badge, and WT green / WS amber transport badges with optional RTT', () => {
    const win = makeFakeWin();
    const perf = createCozyPerf('openbf', { install: false });
    for (let i = 0; i < 120; i += 1) perf.recordFrame(8.33);

    const storage = { getItem: () => null, setItem: () => {} };
    const quality = createQuality({ game: 'openbf', sent: 'balanced', renderer: 'RTX 4060', storage });
    const drs = createDrsController({ initialScale: 0.8, steps: [0.6, 0.8, 1.0] });

    let relayState = {
      transport: 'wt',
      rttMs: 18.4,
      datagramsSent: 1420,
      datagramsReceived: 1390,
      uniSpillsSent: 2,
      uniSpillsReceived: 1,
      droppedSend: 0,
    };
    const relay = { stats: () => relayState };

    const hud = createCozyHud({
      perf,
      quality,
      drs,
      upscaler: 'sgsr1',
      relay,
      win,
      initialVisible: 'compact',
    });
    activeHuds.push(hud);

    const root = shadowOf(hud);
    expect(root.querySelector('.hud-fps').textContent).toBe('120');
    expect(root.querySelector('.hud-sub').textContent).toBe('1536×864');
    expect(root.querySelectorAll('.hud-badge')[0].textContent).toBe('SGSR 80%');

    const transportBadge = root.querySelector('[data-transport]');
    expect(transportBadge.textContent).toBe('WT');
    expect(transportBadge.dataset.transport).toBe('wt');
    expect(transportBadge.nextElementSibling.hidden).toBe(false);
    expect(transportBadge.nextElementSibling.textContent).toBe('18 ms');

    // Switch to WebSocket fallback with unmeasured RTT -> amber WS badge, RTT omitted (never "0 ms")
    relayState = { ...relayState, transport: 'ws', rttMs: null };
    hud.render();
    expect(transportBadge.textContent).toBe('WS');
    expect(transportBadge.dataset.transport).toBe('ws');
    expect(transportBadge.nextElementSibling.hidden).toBe(true);
  });

  it('renders expanded sparkline (16.7/33.3 ms guides + hitch spikes), GPU tier, shaders, and cozy-relay stats', () => {
    const win = makeFakeWin();
    const ctx = makeMock2dContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);

    const perf = createCozyPerf('bo1-zm', { install: false });
    for (let i = 0; i < 100; i += 1) perf.recordFrame(i === 50 ? 42 : 12);

    const hud = createCozyHud({
      perf,
      quality: { tier: 'high', width: 2560, height: 1440, drsScale: 0.9, upscaler: 'sgsr1' },
      shaders: { hits: 412, compiling: 2 },
      relay: {
        stats: () => ({
          transport: 'wt',
          rttMs: 22,
          datagramsSent: 2450,
          datagramsReceived: 2388,
          uniSpillsSent: 3,
          uniSpillsReceived: 1,
          droppedSend: 2,
        }),
      },
      win,
      initialVisible: 'compact',
    });
    activeHuds.push(hud);

    // Compact mode does NOT draw to the sparkline canvas
    expect(ctx.clearRect).not.toHaveBeenCalled();

    // Feed frame samples including normal, >16.7ms hitch, and >33.3ms severe hitch
    hud.recordFrame(11.5);
    hud.recordFrame(12.0);
    hud.recordFrame(24.0);
    hud.recordFrame(42.5);
    hud.recordFrame(12.2);

    hud.setMode('expanded');
    const root = shadowOf(hud);
    const sparkCanvas = root.querySelector('.hud-spark-canvas');
    expect(sparkCanvas.width).toBe(SPARKLINE_WIDTH);
    expect(sparkCanvas.height).toBe(SPARKLINE_HEIGHT);

    // Verify 16.7 & 33.3 reference dashed lines and hitch spike square markers were drawn
    expect(ctx.setLineDash).toHaveBeenCalledWith([2, 2]);
    expect(ctx.fillText).toHaveBeenCalledWith('33', expect.any(Number), expect.any(Number));
    expect(ctx.fillText).toHaveBeenCalledWith('16', expect.any(Number), expect.any(Number));
    const squareMarks = ctx.calls.filter(([op, , , w, h]) => op === 'fillRect' && w === 3 && h === 3);
    expect(squareMarks.length).toBe(2);
    expect(squareMarks.map(([, , , , , color]) => color)).toEqual(['#f0c477', '#f7a18e']);

    // Verify GPU tier, shader cache indicator, and relay stats
    expect(root.querySelector('.hud-tier').textContent).toBe('high');
    expect(root.querySelector('.hud-shader').textContent).toBe('412 hit 2 compiling');
    expect(root.querySelector('.hud-shader').dataset.state).toBe('compiling');

    const relayText = root.querySelectorAll('.hud-section')[2].textContent;
    expect(relayText).toContain('2450');
    expect(relayText).toContain('2388');
    expect(relayText).toContain('4');
    expect(root.querySelector('.hud-drop').textContent).toBe('2');
    expect(root.querySelector('.hud-drop').dataset.warn).toBe('true');
  });

  it('supports isolated single sparkline points, custom positions, pointer-events: none, and clean destroy()', () => {
    const win = makeFakeWin();
    const ctx = makeMock2dContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);

    const hud = createCozyHud({
      perf: null,
      position: 'bottom-left',
      win,
      initialVisible: 'expanded',
    });
    activeHuds.push(hud);

    expect(hud.element.style.bottom).toContain('12px');
    expect(hud.element.style.left).toContain('12px');
    expect(shadowOf(hud).querySelector('style').textContent).toContain('pointer-events: none');

    // Single isolated point draws a crisp 3x3 square mark
    hud.recordFrame(14.0);
    hud.render();
    const singleMarks = ctx.calls.filter(([op, , , w, h]) => op === 'fillRect' && w === 3 && h === 3);
    expect(singleMarks).toHaveLength(1);

    // destroy() removes DOM, cancels rAF, and detaches keydown listener
    hud.destroy();
    expect(document.querySelector('[data-cozy-hud]')).toBeNull();
    expect(win.pendingRafCount()).toBe(0);
    win.dispatch('keydown', { key: 'F3', code: 'F3', preventDefault: vi.fn() });
    expect(hud.visible).toBe(false);
    expect(hud.show()).toBe(false);
  });
});
