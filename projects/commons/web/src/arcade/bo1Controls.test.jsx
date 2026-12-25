import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCsSens } from '../../../backend/arcade/game_web/cozy-cs-sens.mjs';
import {
  CS_PER_ENGINE, SYNTHETIC_EVENTS, createBo1ControlsStore, createBo1EngineBridge,
  createInputModeDetector, createKeybindTranslator, loadLobbyControls, saveLobbyControls, withBo1Controls,
} from '../../../backend/arcade/bo1_web/controls-config.mjs';
import { attachBo1Controls, createControlsCard } from '../../../backend/arcade/bo1_web/controls-ui.mjs';
import Bo1ControlsCard from './Bo1ControlsCard.jsx';

const memoryStorage = () => {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)) };
};

function fakeEngine(dvars = {}) {
  const cmds = [];
  const rawMoves = [];
  let buf = '';
  let lastDvar = '';
  const mod = {
    cmds, rawMoves, sens: null, adsToggle: null, adsScale: null,
    _rex_input_set_mouse_sensitivity: vi.fn((v) => { mod.sens = v; }),
    _rex_input_set_ads_toggle: vi.fn((v) => { mod.adsToggle = v; }),
    _rex_input_set_ads_sensitivity_scale: vi.fn((v) => { mod.adsScale = v; }),
    _rex_input_on_raw_mouse_move: vi.fn((dx, dy) => rawMoves.push([dx, dy])),
    _rex_bo1_cmd_char(ch) { if (ch === 0) { if (buf) cmds.push(buf); buf = ''; } else buf += String.fromCharCode(ch); },
    _rex_bo1_dvar_query() { const name = buf; buf = ''; lastDvar = dvars[name] != null ? String(dvars[name]) : ''; return lastDvar.length; },
    _rex_bo1_dvar_char: (i) => (i >= 0 && i < lastDvar.length ? lastDvar.charCodeAt(i) : 0),
  };
  return mod;
}

afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

describe('BO1 controls store and launch URL', () => {
  it('reuses createCsSens, persists settings, and respects lobby override semantics', () => {
    const storage = memoryStorage();
    const mouse = createCsSens({ game: 'bo1', sent: '2.5', storage });
    const store = createBo1ControlsStore({ mouse, sent: { fov: '90', invert_y: '1', ads_toggle: '1', ads_sens: '0.75', key_preset: 'pc_cod' }, storage });
    expect(store.get()).toMatchObject({ sensitivity: 2.5, fov: 90, invertY: true, adsToggle: true, adsSensScale: 0.75, preset: 'pc_cod', keybinds: { crouch: 'ControlLeft', use: 'KeyE' } });
    store.update({ fov: 95, invertY: false });
    expect(createBo1ControlsStore({ mouse, sent: { fov: '90', invert_y: '1' }, storage }).get()).toMatchObject({ fov: 95, invertY: false });
    expect(createBo1ControlsStore({ mouse, sent: { fov: '80', invert_y: '0' }, storage }).get()).toMatchObject({ fov: 80, invertY: false });
  });

  it('leaves launch URLs untouched until saved, then encodes settings in hash', () => {
    const base = 'https://api.example.test/arcade/bo1/web/?room=zm-1&mode=zm#fridge_token=tok';
    expect(withBo1Controls(base)).toBe(base);
    saveLobbyControls({ fov: 90, invertY: true, adsToggle: true, adsSensScale: 0.8, keybinds: { crouch: 'ControlLeft' } });
    const hash = new URLSearchParams(new URL(withBo1Controls(base)).hash.slice(1));
    expect(['fridge_token', 'fov', 'invert_y', 'ads_toggle', 'ads_sens', 'keys'].map((k) => hash.get(k)))
      .toEqual(['tok', '90', '1', '1', '0.8', 'crouch:ControlLeft']);
  });
});

describe('BO1 keybind translator', () => {
  it('keeps menu keys and form typing working after rebinding and never leaves a doubly-bound action stuck', () => {
    const store = createBo1ControlsStore({ storage: memoryStorage() });
    for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape']) {
      expect(store.setKeybind('reload', key)).toEqual({ ok: false, reason: 'invalid' });
    }
    store.applyPreset('pc_cod');
    const seen = [];
    const onDown = (e) => seen.push(['down', e.code]);
    const onUp = (e) => seen.push(['up', e.code]);
    const translator = createKeybindTranslator({ win: window, doc: document, getKeybinds: () => store.get().keybinds });
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    try {
      for (const code of ['ArrowUp', 'Enter', 'Escape']) window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true }));
      expect(seen).toEqual([['down', 'ArrowUp'], ['down', 'Enter'], ['down', 'Escape']]);
      seen.length = 0;

      const input = document.createElement('input');
      document.body.append(input);
      input.focus();
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyE', bubbles: true, cancelable: true }));
      expect(seen).toEqual([['down', 'KeyE']]);
      input.remove();
      seen.length = 0;

      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyE', bubbles: true, cancelable: true }));
      expect(store.setKeybind('reload', 'KeyE')).toEqual({ ok: true });
      translator.releaseAll();
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyE', bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyE', bubbles: true, cancelable: true }));
      expect(seen).toEqual([['down', 'KeyF'], ['up', 'KeyF'], ['down', 'KeyR'], ['up', 'KeyR']]);
      expect(translator.heldCount()).toBe(0);
    } finally {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      translator.destroy();
    }
  });
});

describe('BO1 engine bridge', () => {
  it('applies sensitivity, ADS scale/toggle, invertY wrapper, and in-match cg_fov', () => {
    const storage = memoryStorage();
    const store = createBo1ControlsStore({ mouse: createCsSens({ game: 'bo1', sent: '2.0', storage }), storage });
    const dvars = { mapname: 'frontend', cg_fov: '65' };
    const mod = fakeEngine(dvars);
    const bridge = createBo1EngineBridge({ store, getModule: () => mod });
    try {
      store.update({ fov: 90, invertY: true, adsToggle: true, adsSensScale: 0.65 });
      bridge.apply();
      bridge.apply();
      expect([mod.sens, mod.adsToggle, mod.adsScale]).toEqual([2.0 / CS_PER_ENGINE, 1, 0.65]);
      mod._rex_input_on_raw_mouse_move(10, 4);
      expect(mod.rawMoves).toEqual([[10, -4]]);
      expect(mod.cmds).toEqual([]);
      dvars.mapname = 'zombie_theater';
      for (let i = 0; i < 4; i += 1) bridge.syncFov();
      expect(mod.cmds).toEqual(['set cg_fov 90', 'set cg_fov 90', 'set cg_fov 90']);
    } finally {
      bridge.destroy();
    }
  });
});

describe('In-game Controls card co-op, held keys, and mouse return', () => {
  it('does not pause in co-op, releases held keys on open, and gives mouse back on next click after close', () => {
    const canvas = document.createElement('canvas');
    canvas.tabIndex = 0;
    const requestPointerLock = vi.fn();
    canvas.requestPointerLock = requestPointerLock;
    canvas.addEventListener('mousedown', () => canvas.requestPointerLock());
    const trigger = document.createElement('button');
    document.body.append(canvas, trigger);

    const setDrawer = vi.fn();
    const api = attachBo1Controls({
      mouse: createCsSens({ game: 'bo1', sent: '1.0', storage: memoryStorage() }),
      triggerEl: trigger, canvas, isStarted: () => true, setDrawer, doc: document, win: window,
    });
    const seen = [];
    const onDown = (e) => seen.push(['down', e.code, SYNTHETIC_EVENTS.has(e)]);
    const onUp = (e) => seen.push(['up', e.code, SYNTHETIC_EVENTS.has(e)]);
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    try {
      api.store.applyPreset('pc_cod');
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW', bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ControlLeft', bubbles: true, cancelable: true }));
      seen.length = 0;

      trigger.click();
      expect(api.card.isOpen()).toBe(true);
      expect(seen.some(([dir, code]) => dir === 'down' && (code === 'KeyP' || code === 'Escape'))).toBe(false);
      expect(seen).toEqual(expect.arrayContaining([['up', 'KeyW', true], ['up', 'KeyC', true]]));

      api.card.close();
      expect(api.card.elements.backdrop.hidden).toBe(true);
      expect(setDrawer).toHaveBeenCalledWith(false);
      expect(document.activeElement).toBe(canvas);
      canvas.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }));
      expect(requestPointerLock).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      api.destroy();
      canvas.remove();
      trigger.remove();
    }
  });

  it('auto-switches to Controller view and warns on two controllers', () => {
    let pads = [];
    const detector = createInputModeDetector({ win: window, nav: { getGamepads: () => pads }, pollMs: 60000 });
    const card = createControlsCard({ store: createBo1ControlsStore({ storage: memoryStorage() }), inputMode: detector });
    try {
      card.open();
      expect(card.elements.card.textContent).toContain('P to pause immediately');
      pads = [
        { connected: true, index: 0, id: 'Xbox Wireless Controller', buttons: [], axes: [0, 0, 0, 0] },
        { connected: true, index: 1, id: 'DualSense Wireless Controller', buttons: [], axes: [0, 0, 0, 0] },
      ];
      window.dispatchEvent(new Event('gamepadconnected'));
      expect(detector.get().mode).toBe('gamepad');
      expect(card.elements.card.textContent).toContain('Two controllers connected');
    } finally {
      card.destroy();
      detector.destroy();
    }
  });
});

describe('Lobby Bo1ControlsCard', () => {
  it('renders before play, switches views, and persists edits', () => {
    const mouse = { mouse: { sensitivity: 1.2, dpi: 800 }, change: vi.fn(), keep: vi.fn(async () => {}) };
    render(<Bo1ControlsCard mouse={mouse} />);
    expect(screen.getByText(/On-screen prompts show Xbox buttons/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '90°' }));
    fireEvent.click(screen.getByLabelText(/Invert Y look/i));
    expect(loadLobbyControls()).toMatchObject({ fov: 90, invertY: true });
    fireEvent.click(screen.getByRole('button', { name: /^Controller/i }));
    expect(screen.getByText(/Reload \/ Buy \/ Revive/i)).toBeTruthy();
  });
});
