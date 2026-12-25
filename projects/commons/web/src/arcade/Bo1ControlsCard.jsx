import React, { useEffect, useState } from 'react';
import MouseSetting from './MouseSetting.jsx';
import {
  BO1_ACTIONS, BO1_KEY_PRESETS, CONTROLLER_LAYOUT, FOV_PRESETS, MAX_ADS_SCALE, MAX_FOV, MIN_ADS_SCALE, MIN_FOV,
  applyKeyRebind, formatKeyCode, loadLobbyControls, presetIdForKeys, readConnectedGamepads, saveLobbyControls,
} from '../../../backend/arcade/bo1_web/controls-config.mjs';

const FACE_COLORS = { 'face-a': '#3cb964', 'face-b': '#e04f47', 'face-x': '#3f8cff', 'face-y': '#f0b82e' };

function XboxBadge({ xbox }) {
  const face = FACE_COLORS[xbox.shape];
  if (face) {
    return (
      <svg width="20" height="20" viewBox="0 0 20 20" aria-label={`Xbox ${xbox.label}`} style={{ flex: 'none', verticalAlign: 'middle' }}>
        <circle cx="10" cy="10" r="8.5" fill="#191614" stroke={face} strokeWidth="1.8" />
        <text x="10" y="10.4" textAnchor="middle" dominantBaseline="central" fontFamily="system-ui, sans-serif" fontWeight="700" fontSize="10" fill={face}>{xbox.id}</text>
      </svg>
    );
  }
  const label = xbox.id === 'START' ? 'Start' : xbox.id === 'BACK' ? 'Back' : xbox.id.replace('DPAD_', 'D');
  const w = Math.max(26, label.length * 7 + 10);
  return (
    <svg width={w} height="19" viewBox={`0 0 ${w} 19`} aria-label={`Xbox ${xbox.label}`} style={{ flex: 'none', verticalAlign: 'middle' }}>
      <rect x="1" y="1.5" width={w - 2} height="16" rx={xbox.shape === 'stick' ? 8 : 4} fill="#1b1815" stroke="#8f8476" strokeWidth="1.3" />
      <text x={w / 2} y="10" textAnchor="middle" dominantBaseline="central" fontFamily="system-ui, sans-serif" fontWeight="700" fontSize="9.5" fill="#ece3d4">{label}</text>
    </svg>
  );
}

export default function Bo1ControlsCard({ mouse, compact = false }) {
  const [controls, setControls] = useState(loadLobbyControls);
  const [pads, setPads] = useState(() => readConnectedGamepads());
  const [view, setView] = useState(() => (readConnectedGamepads().length ? 'controller' : 'keyboard'));
  const [manualView, setManualView] = useState(false);
  const [listening, setListening] = useState(null);
  const [note, setNote] = useState('');

  useEffect(() => {
    const sync = () => {
      const next = readConnectedGamepads();
      setPads(next);
      if (!manualView) setView(next.length ? 'controller' : 'keyboard');
    };
    window.addEventListener('gamepadconnected', sync);
    window.addEventListener('gamepaddisconnected', sync);
    return () => { window.removeEventListener('gamepadconnected', sync); window.removeEventListener('gamepaddisconnected', sync); };
  }, [manualView]);

  useEffect(() => {
    if (!listening) return undefined;
    const onKeyDown = (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      if (event.code === 'Escape') { setListening(null); setNote('Keybind cancelled.'); return; }
      setControls((prev) => {
        const res = applyKeyRebind(prev.keybinds, listening, event.code);
        if (!res.ok) { setNote(`${formatKeyCode(event.code)} cannot be bound here.`); return prev; }
        const saved = saveLobbyControls({ ...prev, keybinds: res.keybinds });
        setNote(`Bound to ${formatKeyCode(event.code)}.`);
        setListening(null);
        return saved;
      });
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [listening]);

  const update = (patch) => setControls((prev) => saveLobbyControls({ ...prev, ...patch }));
  const preset = presetIdForKeys(controls.keybinds);
  const switchView = (next) => { setManualView(true); setListening(null); setView(next); };

  return (
    <section className="halo-card" aria-label="Controls">
      <div className="cod-row" style={{ flexWrap: 'wrap', gap: 10 }}>
        <h2>{view === 'controller' ? 'Controller' : 'Keyboard and mouse'}</h2>
        <div className="halo-lobby-actions" role="group" aria-label="Control layout">
          <button type="button" className={view === 'keyboard' ? 'halo-btn halo-btn-primary' : 'halo-btn'} aria-pressed={view === 'keyboard'} onClick={() => switchView('keyboard')}>Keyboard</button>
          <button type="button" className={view === 'controller' ? 'halo-btn halo-btn-primary' : 'halo-btn'} aria-pressed={view === 'controller'} onClick={() => switchView('controller')}>Controller{pads.length ? ` (${pads.length})` : ''}</button>
        </div>
      </div>

      {!compact && mouse && <MouseSetting {...mouse} />}

      {!compact && (
        <>
          <div className="cod-picks" role="group" aria-label="Game control settings" style={{ alignItems: 'start' }}>
            <label className="cod-pick">
              <span>Field of view: {controls.fov}°</span>
              <input type="range" min={MIN_FOV} max={MAX_FOV} step={1} value={controls.fov} onChange={(e) => update({ fov: Number(e.target.value) })} />
              <span className="halo-lobby-actions" style={{ marginTop: 4 }}>
                {FOV_PRESETS.map((n) => <button key={n} type="button" className={controls.fov === n ? 'halo-btn halo-btn-primary' : 'halo-btn'} aria-pressed={controls.fov === n} onClick={() => update({ fov: n })}>{n}°</button>)}
              </span>
            </label>
            <label className="cod-pick">
              <span>ADS sensitivity: {controls.adsSensScale.toFixed(2)}×</span>
              <input type="range" min={MIN_ADS_SCALE} max={MAX_ADS_SCALE} step={0.05} value={controls.adsSensScale} onChange={(e) => update({ adsSensScale: Number(e.target.value) })} />
            </label>
          </div>
          <div className="cod-checks" role="group" aria-label="Input toggles">
            <label className="cod-check"><input type="checkbox" checked={controls.invertY} onChange={(e) => update({ invertY: e.target.checked })} /><span>Invert Y look (mouse)</span></label>
            <label className="cod-check"><input type="checkbox" checked={controls.adsToggle} onChange={(e) => update({ adsToggle: e.target.checked })} /><span>Toggle ADS</span></label>
          </div>
        </>
      )}

      {view === 'controller' ? (
        <>
          <p>{pads.length ? `Connected: ${pads.map((p) => `Pad ${p.slot} (${p.name})`).join(' · ')}.` : 'Plug in or wake any standard USB/Bluetooth controller to play.'}</p>
          {pads.length >= 2 && <p role="status">Two controllers detected: Pad 1 controls Player 1 and Pad 2 is assigned to Player 2 (unused in solo/online).</p>}
          <dl className="cod-keys">
            {CONTROLLER_LAYOUT.map((item) => <div key={item.label}><dt>{item.label}</dt><dd><XboxBadge xbox={item.xbox} /></dd></div>)}
          </dl>
        </>
      ) : (
        <>
          <p>On-screen prompts show Xbox buttons. Press <kbd>P</kbd> to pause immediately (<kbd>Esc</kbd> unlocks the mouse first).{!compact && ' Click any key to rebind.'}</p>
          {!compact && (
            <div className="halo-lobby-actions" role="group" aria-label="Keybind presets">
              {Object.values(BO1_KEY_PRESETS).map((p) => (
                <button key={p.id} type="button" className={preset === p.id ? 'halo-btn halo-btn-primary' : 'halo-btn'} aria-pressed={preset === p.id} onClick={() => { setListening(null); setNote(`Loaded ${p.label} keys.`); update({ keybinds: { ...p.keys } }); }}>
                  {p.label}
                </button>
              ))}
              {preset === 'custom' && <button type="button" className="halo-btn" onClick={() => { setListening(null); setNote('Reset keys to default.'); update({ keybinds: {} }); }}>Reset keys</button>}
            </div>
          )}
          <dl className="cod-keys">
            {BO1_ACTIONS.map((action) => {
              const code = action.rebindable ? (controls.keybinds[action.id] || action.defaultCode) : null;
              const isListening = listening === action.id;
              return (
                <div key={action.id}>
                  <dt style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><XboxBadge xbox={action.xbox} /><span>{action.label}</span></dt>
                  <dd>
                    {!compact && action.rebindable ? (
                      <button type="button" className="halo-btn" aria-pressed={isListening} style={{ padding: '2px 8px', minHeight: 26, fontSize: 12 }} onClick={() => { setListening(isListening ? null : action.id); setNote(isListening ? '' : `Press a key for ${action.label} (Esc cancels).`); }}>
                        {isListening ? 'Press key…' : formatKeyCode(code)}
                      </button>
                    ) : <kbd>{code ? formatKeyCode(code) : action.mouseHint}</kbd>}
                  </dd>
                </div>
              );
            })}
          </dl>
          {note && <p role="status">{note}</p>}
        </>
      )}
    </section>
  );
}
