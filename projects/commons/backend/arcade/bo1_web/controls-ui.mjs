import {
  BO1_ACTIONS, BO1_KEY_PRESETS, CONTROLLER_LAYOUT, FOV_PRESETS, MAX_ADS_SCALE, MAX_FOV, MIN_ADS_SCALE, MIN_FOV,
  createBo1ControlsStore, createBo1EngineBridge, createInputModeDetector, createKeybindTranslator, effectiveCodeFor, formatKeyCode,
} from './controls-config.mjs';
import { createTouchControls } from './touch-controls.mjs';

export const CONTROLS_RESERVED_PARAMS = Object.freeze(['fov', 'invert_y', 'ads_toggle', 'ads_sens', 'key_preset', 'keys']);

const STYLE = `
.bo1-ctrl-backdrop { position: fixed; inset: 0; z-index: 2147482900; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(6, 5, 5, 0.72); backdrop-filter: blur(4px); }
.bo1-ctrl-backdrop[hidden] { display: none; }
.bo1-ctrl-card { width: min(600px, 96vw); max-height: min(86vh, 660px); display: flex; flex-direction: column; border: 1px solid rgba(233, 130, 42, 0.4); border-top: 3px solid #f08a24; border-radius: 4px; background: rgba(16, 13, 11, 0.97); color: #f1e9dc; font: 13px/1.4 system-ui, sans-serif; box-shadow: 0 18px 48px rgba(0, 0, 0, 0.7); overflow: hidden; }
.bo1-ctrl-card:focus { outline: none; }
.bo1-ctrl-card button:focus-visible { outline: 2px solid #f08a24; outline-offset: 2px; }
.bo1-ctrl-head { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-bottom: 1px solid rgba(233, 130, 42, 0.24); }
.bo1-ctrl-head h2 { margin: 0; flex: 1; font: 400 20px/1 Impact, 'Haettenschweiler', 'Arial Narrow', sans-serif; letter-spacing: 0.05em; text-transform: uppercase; color: #f7f1e6; }
.bo1-ctrl-pill { padding: 2px 8px; border-radius: 999px; border: 1px solid rgba(240, 138, 36, 0.45); background: rgba(240, 138, 36, 0.14); color: #f08a24; font-size: 11px; font-weight: 600; }
.bo1-ctrl-tabs { display: flex; gap: 4px; padding: 0 14px; border-bottom: 1px solid rgba(233, 130, 42, 0.22); }
.bo1-ctrl-tabs button { padding: 9px 12px; border: 0; border-bottom: 2px solid transparent; border-radius: 0; background: none; color: #c9bda9; font: 600 12px/1 system-ui, sans-serif; text-transform: uppercase; letter-spacing: 0.05em; cursor: pointer; }
.bo1-ctrl-tabs button[aria-selected="true"] { border-bottom-color: #f08a24; color: #fff; }
.bo1-ctrl-body { padding: 12px 14px 14px; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }
.bo1-ctrl-banner, .bo1-ctrl-warn { margin: 0; padding: 8px 10px; border-left: 3px solid #f08a24; background: rgba(240, 138, 36, 0.1); color: #f1e9dc; font-size: 12px; }
.bo1-ctrl-warn { border-left-color: #f2b84b; background: rgba(242, 184, 75, 0.14); color: #f7e4bc; }
.bo1-ctrl-presets, .bo1-ctrl-fov-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.bo1-ctrl-presets button, .bo1-ctrl-btn, .bo1-ctrl-fov-row button { padding: 5px 10px; border-radius: 3px; border: 1px solid rgba(233, 130, 42, 0.34); background: #1e1915; color: #f1e9dc; font: 600 12px/1.2 system-ui, sans-serif; cursor: pointer; }
.bo1-ctrl-fov-row button { flex: 1 1 54px; font-family: ui-monospace, monospace; }
.bo1-ctrl-presets button[aria-pressed="true"], .bo1-ctrl-fov-row button[aria-pressed="true"] { border-color: #f08a24; background: #f08a24; color: #140d05; }
.bo1-ctrl-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(225px, 1fr)); gap: 6px 14px; }
.bo1-ctrl-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 5px 0; border-bottom: 1px solid rgba(255, 255, 255, 0.08); }
.bo1-ctrl-label { display: flex; align-items: center; gap: 7px; min-width: 0; color: #dfd6c7; font-size: 12.5px; }
.bo1-ctrl-label small { display: block; color: #9c9182; font-size: 11px; }
.bo1-ctrl-key { display: inline-flex; align-items: center; gap: 5px; flex: none; }
.bo1-ctrl-bind { min-width: 52px; justify-content: center; padding: 3px 8px; border-radius: 3px; border: 1px solid rgba(233, 130, 42, 0.36); background: #0e0c0a; color: #f08a24; font: 600 11.5px/1.3 ui-monospace, monospace; text-align: center; cursor: pointer; }
.bo1-ctrl-bind.listening { border-color: #fff; background: #f08a24; color: #140d05; }
.bo1-ctrl-bind[disabled] { opacity: 0.75; cursor: default; border-style: dashed; color: #c9bda9; }
.bo1-ctrl-hint { color: #9c9182; font-size: 11px; }
.bo1-ctrl-status { margin: 0; min-height: 16px; color: #f08a24; font-size: 12px; }
.bo1-ctrl-settings { display: grid; gap: 11px; }
.bo1-ctrl-field { display: grid; gap: 4px; color: #c9bda9; font-size: 12px; }
.bo1-ctrl-field-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.bo1-ctrl-field-head strong { color: #f7f1e6; font: 600 12px ui-monospace, monospace; }
.bo1-ctrl-field input[type="range"] { width: 100%; accent-color: #f08a24; }
.bo1-ctrl-check { display: flex; align-items: center; gap: 8px; color: #e8dfd0; font-size: 13px; cursor: pointer; }
.bo1-ctrl-check input { width: auto; accent-color: #f08a24; }
.bo1-xb { display: inline-flex; align-items: center; justify-content: center; flex: none; vertical-align: middle; }
`;

const FACE_COLORS = { 'face-a': '#3cb964', 'face-b': '#e04f47', 'face-x': '#3f8cff', 'face-y': '#f0b82e' };

function el(doc, tag, props = {}, ...children) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'className') node.className = v;
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
    else if (k in node && k !== 'list') node[k] = v;
    else if (v != null) node.setAttribute(k, String(v));
  }
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

export function createXboxBadge(xbox, doc = globalThis.document) {
  const wrap = el(doc, 'span', { className: 'bo1-xb', 'aria-label': `Xbox ${xbox.label}`, title: `Xbox ${xbox.label}` });
  const face = FACE_COLORS[xbox.shape];
  if (face) {
    wrap.innerHTML = `<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8.5" fill="#191614" stroke="${face}" stroke-width="1.8"/><text x="10" y="10.4" text-anchor="middle" dominant-baseline="central" font-family="system-ui,sans-serif" font-weight="700" font-size="10" fill="${face}">${xbox.id}</text></svg>`;
  } else {
    const label = xbox.id === 'START' ? 'Start' : xbox.id === 'BACK' ? 'Back' : xbox.id.replace('DPAD_', 'D');
    const w = Math.max(26, label.length * 7 + 10);
    const rx = xbox.shape === 'stick' ? 8 : 4;
    wrap.innerHTML = `<svg width="${w}" height="19" viewBox="0 0 ${w} 19" aria-hidden="true"><rect x="1" y="1.5" width="${w - 2}" height="16" rx="${rx}" fill="#1b1815" stroke="#8f8476" stroke-width="1.3"/><text x="${w / 2}" y="10" text-anchor="middle" dominant-baseline="central" font-family="system-ui,sans-serif" font-weight="700" font-size="9.5" fill="#ece3d4">${label}</text></svg>`;
  }
  return wrap;
}

export function createControlsCard({ store, inputMode, doc = globalThis.document, win = globalThis.window, touch = null, onOpen = () => {}, onClose = () => {} } = {}) {
  const style = el(doc, 'style', { textContent: STYLE });
  const modePill = el(doc, 'span', { className: 'bo1-ctrl-pill' });
  const closeBtn = el(doc, 'button', { type: 'button', className: 'bo1-ctrl-btn', textContent: 'Close', on: { click: () => setOpen(false) } });
  const head = el(doc, 'header', { className: 'bo1-ctrl-head' }, el(doc, 'h2', { textContent: 'Controls' }), modePill, closeBtn);
  const tabButtons = {};
  const tabs = el(doc, 'div', { className: 'bo1-ctrl-tabs', role: 'tablist' }, ...[['keyboard', 'Keyboard'], ['controller', 'Controller'], ['settings', 'Settings']].map(([id, label]) => {
    const b = el(doc, 'button', { type: 'button', role: 'tab', textContent: label, on: { click: () => { manualTab = true; activeTab = id; listeningAction = null; render(); } } });
    tabButtons[id] = b;
    return b;
  }));
  const body = el(doc, 'div', { className: 'bo1-ctrl-body' });
  const card = el(doc, 'section', { className: 'bo1-ctrl-card', role: 'dialog', 'aria-label': 'Controls and settings', tabIndex: -1 }, head, tabs, body);
  const backdrop = el(doc, 'div', { className: 'bo1-ctrl-backdrop', hidden: true, on: { click: (e) => { if (e.target === backdrop) setOpen(false); } } }, card);

  let open = false;
  let activeTab = inputMode?.get?.().mode === 'gamepad' ? 'controller' : 'keyboard';
  let manualTab = false;
  let listeningAction = null;
  let statusMessage = '';
  const trappedKeys = new Set();

  function placeInHost() {
    const full = doc.fullscreenElement;
    const host = !full || full.matches?.('canvas, video, iframe') ? doc.body : full;
    if (host && backdrop.parentNode !== host) host.append(style, backdrop);
  }

  function setOpen(next) {
    const target = Boolean(next);
    if (target === open) return;
    open = target;
    listeningAction = null;
    statusMessage = '';
    backdrop.hidden = !open;
    if (open) {
      manualTab = false;
      const detected = inputMode?.get?.().mode;
      if (detected === 'gamepad') activeTab = 'controller';
      else if (activeTab === 'controller') activeTab = 'keyboard';
      if (doc.pointerLockElement) doc.exitPointerLock?.();
      onOpen();
      placeInHost();
      render();
      card.focus?.();
    } else {
      onClose();
    }
  }

  function renderKeyboard(s) {
    const banner = el(doc, 'p', { className: 'bo1-ctrl-banner', innerHTML: 'On-screen prompts show Xbox buttons. Press <b>P</b> to pause immediately (<b>Esc</b> unlocks the mouse first). Click a key to rebind.' });
    const presets = el(doc, 'div', { className: 'bo1-ctrl-presets', role: 'group', 'aria-label': 'Key presets' },
      ...Object.values(BO1_KEY_PRESETS).map((p) => el(doc, 'button', {
        type: 'button', textContent: p.label, 'aria-pressed': String(s.preset === p.id),
        on: { click: () => { listeningAction = null; store.applyPreset(p.id); statusMessage = `Loaded ${p.label} keys.`; render(); } },
      })),
      s.preset === 'custom' && el(doc, 'button', { type: 'button', textContent: 'Reset', on: { click: () => { listeningAction = null; store.applyPreset('default'); statusMessage = 'Reset keys to default.'; render(); } } }),
    );
    const grid = el(doc, 'div', { className: 'bo1-ctrl-grid' }, ...BO1_ACTIONS.map((action) => {
      const code = effectiveCodeFor(action.id, s.keybinds);
      const isListening = listeningAction === action.id;
      const bindBtn = action.rebindable
        ? el(doc, 'button', {
          type: 'button',
          className: `bo1-ctrl-bind${isListening ? ' listening' : ''}`,
          textContent: isListening ? 'Press key…' : formatKeyCode(code),
          'aria-label': `Key for ${action.label}: ${formatKeyCode(code)}`,
          'aria-pressed': String(isListening),
          on: { click: () => { listeningAction = isListening ? null : action.id; statusMessage = listeningAction ? `Press a key for ${action.label} (Esc cancels).` : ''; render(); } },
        })
        : el(doc, 'button', { type: 'button', className: 'bo1-ctrl-bind', disabled: true, textContent: action.mouseHint || 'Mouse' });
      return el(doc, 'div', { className: 'bo1-ctrl-row' },
        el(doc, 'div', { className: 'bo1-ctrl-label' }, createXboxBadge(action.xbox, doc), el(doc, 'span', {}, action.label, action.note && el(doc, 'small', { textContent: action.note }))),
        el(doc, 'div', { className: 'bo1-ctrl-key' }, bindBtn, action.rebindable && action.mouseHint && el(doc, 'span', { className: 'bo1-ctrl-hint', textContent: `/ ${action.mouseHint}` })),
      );
    }));
    body.append(banner, presets, grid, el(doc, 'p', { className: 'bo1-ctrl-status', role: 'status', textContent: statusMessage }));
  }

  function renderController(info) {
    const pads = info.pads || [];
    body.append(el(doc, 'p', {
      className: 'bo1-ctrl-banner',
      textContent: pads.length ? `Connected: ${pads.map((p) => `Pad ${p.slot} (${p.name})`).join(' · ')}.` : 'No controller detected yet. Plug in or wake a standard controller and press a button.',
    }));
    if (pads.length >= 2) {
      body.append(el(doc, 'p', { className: 'bo1-ctrl-warn', textContent: 'Two controllers connected: Pad 1 controls Player 1 and Pad 2 is assigned to Player 2 (unused in solo/online).' }));
    }
    body.append(el(doc, 'div', { className: 'bo1-ctrl-grid' }, ...CONTROLLER_LAYOUT.map((item) => el(doc, 'div', { className: 'bo1-ctrl-row' },
      el(doc, 'span', { className: 'bo1-ctrl-label', textContent: item.label }),
      el(doc, 'span', { className: 'bo1-ctrl-key' }, createXboxBadge(item.xbox, doc)),
    ))));
  }

  function renderSettings(s) {
    const range = (label, min, max, step, value, fmt, onInput) => {
      const out = el(doc, 'strong', { textContent: fmt(value) });
      const input = el(doc, 'input', { type: 'range', min, max, step, value, on: { input: () => { const n = Number(input.value); out.textContent = fmt(n); onInput(n); } } });
      return { field: el(doc, 'label', { className: 'bo1-ctrl-field' }, el(doc, 'span', { className: 'bo1-ctrl-field-head' }, el(doc, 'span', { textContent: label }), out), input), input, out };
    };
    const sens = range('Mouse sensitivity (Counter-Strike scale)', 0.05, 10, 0.05, s.sensitivity, (v) => v.toFixed(2), (v) => store.setSensitivity(v));
    const ads = range('Aim down sights sensitivity', MIN_ADS_SCALE, MAX_ADS_SCALE, 0.05, s.adsSensScale, (v) => `${v.toFixed(2)}×`, (v) => store.update({ adsSensScale: v }));
    const fov = range('Field of view (in-match)', MIN_FOV, MAX_FOV, 1, s.fov, (v) => `${Math.round(v)}°`, (v) => {
      store.update({ fov: v });
      for (const b of fovBtns) b.setAttribute('aria-pressed', String(Number(b.dataset.fov) === Math.round(v)));
    });
    const fovBtns = FOV_PRESETS.map((n) => {
      const b = el(doc, 'button', {
        type: 'button', textContent: n === 65 ? '65° (360)' : `${n}°`, 'aria-pressed': String(s.fov === n),
        on: { click: () => { store.update({ fov: n }); fov.input.value = String(n); fov.out.textContent = `${n}°`; for (const o of fovBtns) o.setAttribute('aria-pressed', String(o === b)); } },
      });
      b.dataset.fov = String(n);
      return b;
    });
    fov.field.append(el(doc, 'div', { className: 'bo1-ctrl-fov-row' }, ...fovBtns));
    const check = (label, checked, onChange) => el(doc, 'label', { className: 'bo1-ctrl-check' },
      el(doc, 'input', { type: 'checkbox', checked, on: { change: (e) => onChange(e.target.checked) } }),
      el(doc, 'span', { textContent: label }),
    );
    body.append(el(doc, 'div', { className: 'bo1-ctrl-settings' },
      sens.field, ads.field, fov.field,
      check('Invert Y look (mouse)', s.invertY, (v) => store.update({ invertY: v })),
      check('Toggle ADS (right-click toggles aim)', s.adsToggle, (v) => store.update({ adsToggle: v })),
      touch && check('Touch controls (prototype, off by default)', touch.isEnabled(), (v) => touch.setEnabled(v)),
    ));
  }

  function render() {
    const s = store.get();
    const info = inputMode ? inputMode.get() : { mode: 'kbm', pads: [] };
    modePill.textContent = info.mode === 'gamepad' ? `Controller (${info.pads[0]?.name || 'Pad 1'})` : 'Keyboard + Mouse';
    for (const [id, btn] of Object.entries(tabButtons)) btn.setAttribute('aria-selected', String(activeTab === id));
    body.replaceChildren();
    if (activeTab === 'keyboard') renderKeyboard(s);
    else if (activeTab === 'controller') renderController(info);
    else renderSettings(s);
  }

  const onKeyDown = (event) => {
    if (listeningAction && open) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      if (event.code === 'Escape') { listeningAction = null; statusMessage = 'Keybind cancelled.'; render(); return; }
      const res = store.setKeybind(listeningAction, event.code);
      statusMessage = res.ok ? `Bound to ${formatKeyCode(event.code)}.` : `${formatKeyCode(event.code)} cannot be bound here.`;
      if (res.ok) listeningAction = null;
      render();
      return;
    }
    if (open) {
      if (event.code === 'Escape' || event.code === 'KeyH') {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) setOpen(false);
        return;
      }
      if (!event.repeat) trappedKeys.add(event.code);
      event.stopImmediatePropagation();
      return;
    }
    if (event.code === 'KeyH' && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !doc.pointerLockElement) {
      const target = doc.activeElement;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setOpen(true);
    }
  };
  const onKeyUp = (event) => { if (trappedKeys.delete(event.code)) event.stopImmediatePropagation(); };
  const onFullscreenChange = () => placeInHost();

  win?.addEventListener?.('keydown', onKeyDown, true);
  win?.addEventListener?.('keyup', onKeyUp, true);
  doc?.addEventListener?.('fullscreenchange', onFullscreenChange);

  const unsubStore = store.subscribe(() => { if (open && activeTab !== 'settings') render(); });
  const unsubMode = inputMode?.subscribe?.((info) => {
    if (!manualTab) {
      if (info.mode === 'gamepad' && activeTab === 'keyboard') activeTab = 'controller';
      else if (info.mode === 'kbm' && activeTab === 'controller') activeTab = 'keyboard';
    }
    if (open) render();
  });

  placeInHost();
  render();
  return {
    open: () => setOpen(true),
    close: () => setOpen(false),
    toggle: () => setOpen(!open),
    isOpen: () => open,
    elements: { backdrop, card },
    destroy() {
      unsubStore();
      unsubMode?.();
      win?.removeEventListener?.('keydown', onKeyDown, true);
      win?.removeEventListener?.('keyup', onKeyUp, true);
      doc?.removeEventListener?.('fullscreenchange', onFullscreenChange);
      style.remove();
      backdrop.remove();
    },
  };
}

export function attachBo1Controls({
  mouse, paramOf = () => '', saved = {}, reserved = null, triggerEl = null,
  adsToggleEl = null, sensitivityEl = null, sensValueEl = null, canvas = null,
  isStarted = () => false, setDrawer = null, getModule = () => globalThis.Module,
  win = globalThis.window, doc = globalThis.document,
} = {}) {
  if (reserved) for (const key of CONTROLS_RESERVED_PARAMS) reserved[key] = true;
  const store = createBo1ControlsStore({
    mouse,
    sent: { invert_y: paramOf('invert_y'), fov: paramOf('fov'), ads_toggle: paramOf('ads_toggle'), ads_sens: paramOf('ads_sens'), key_preset: paramOf('key_preset'), keys: paramOf('keys') },
    legacy: { adsToggle: saved.adsToggle === true },
  });
  const inputMode = createInputModeDetector({ win });
  const bridge = createBo1EngineBridge({ store, getModule });

  let card = null;
  const touch = createTouchControls({
    doc, win, getModule,
    onActivity: () => inputMode.setMode('touch'),
    onOpenControls: () => card?.open?.(),
  });
  const translator = createKeybindTranslator({
    win, doc,
    getKeybinds: () => store.get().keybinds,
    isSuspended: () => Boolean(card?.isOpen?.() || doc?.querySelector?.('.cozy-after:not([hidden]), #after:not([hidden])')),
  });

  card = createControlsCard({
    store, inputMode, doc, win, touch,
    onOpen: () => translator.releaseAll(),
    onClose: () => { if (isStarted()) { setDrawer?.(false); canvas?.focus?.(); } },
  });

  let prevKeySig = JSON.stringify(store.get().keybinds);
  const syncShell = (s) => {
    const nextSig = JSON.stringify(s.keybinds);
    if (nextSig !== prevKeySig) { prevKeySig = nextSig; translator.releaseAll(); }
    if (adsToggleEl && adsToggleEl.checked !== s.adsToggle) adsToggleEl.checked = s.adsToggle;
    if (sensitivityEl && Number(sensitivityEl.value) !== s.sensitivity) sensitivityEl.value = String(s.sensitivity);
    if (sensValueEl) sensValueEl.textContent = s.sensitivity.toFixed(2);
  };
  const unsub = store.subscribe(syncShell);
  syncShell(store.get());

  const onTrigger = () => card.toggle();
  const onAds = () => store.update({ adsToggle: adsToggleEl.checked });
  const onSens = () => store.setSensitivity(sensitivityEl.value);
  triggerEl?.addEventListener('click', onTrigger);
  adsToggleEl?.addEventListener('change', onAds);
  sensitivityEl?.addEventListener('input', onSens);

  return {
    store, bridge, card, touch, translator, inputMode,
    setMouse: (nextMouse) => store.setMouse(nextMouse),
    attach() { bridge.apply(); bridge.startFovLoop(); },
    apply: () => bridge.apply(),
    destroy() {
      unsub();
      triggerEl?.removeEventListener('click', onTrigger);
      adsToggleEl?.removeEventListener('change', onAds);
      sensitivityEl?.removeEventListener('input', onSens);
      card.destroy();
      touch.destroy();
      translator.destroy();
      bridge.destroy();
      inputMode.destroy();
    },
  };
}
