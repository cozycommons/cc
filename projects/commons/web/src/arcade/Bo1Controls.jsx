import React, { useEffect, useState } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import MouseSetting from './MouseSetting.jsx';
import { Pick } from './codLobby.jsx';
import { ACTIONS, AIM_SPEEDS, VIEWS, bindKey, keyFor, keyName, loadControls, saveControls } from '../../../backend/arcade/bo1_web/controls.mjs';

const MOUSE_ACTIONS = [['Fire', 'RT', 'Left click'], ['Aim', 'LT', 'Right click']];
const VIEW_OPTIONS = VIEWS.map((view) => ({ id: view, label: view === VIEWS[0] ? `${view} (original)` : String(view) }));
const AIM_OPTIONS = AIM_SPEEDS.map((aim) => ({ id: aim, label: aim === 100 ? 'Same as normal' : `${aim}%` }));

export default function Bo1Controls({ mouse }) {
  const [controls, setControls] = useState(() => loadControls());
  const [asking, setAsking] = useState(null);
  const [note, setNote] = useState('');
  const change = (part) => setControls(saveControls({ ...controls, ...part }));

  useEffect(() => {
    if (!asking) return undefined;
    const onKey = (event) => {
      if (event.repeat) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.code === 'Escape') { setAsking(null); setNote(''); return; }
      const keys = bindKey(controls.keys, asking, event.code);
      if (!keys) { setNote(`${event.key} cannot be used. Press another key, or Esc to stop.`); return; }
      setControls(saveControls({ ...controls, keys }));
      setAsking(null);
      setNote('');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [asking, controls]);

  const ask = (id) => { setAsking(asking === id ? null : id); setNote(''); };
  return (
    <section className="halo-card" aria-label="Controls">
      <h2>Mouse and view</h2>
      <MouseSetting {...mouse} />
      <div className="cod-picks">
        <Pick label="Sensitivity while aiming" value={controls.aim} options={AIM_OPTIONS} onChange={(aim) => change({ aim })} />
        <Pick label="Field of view" value={controls.view} options={VIEW_OPTIONS} onChange={(view) => change({ view })} />
      </div>
      <div className="cod-checks">
        <label className="cod-check"><Checkbox checked={controls.invert} onCheckedChange={(on) => change({ invert: Boolean(on) })} /><span>Invert mouse look</span></label>
        <label className="cod-check"><Checkbox checked={controls.adsToggle} onCheckedChange={(on) => change({ adsToggle: Boolean(on) })} /><span>Right click switches aiming on and off</span></label>
      </div>
      <h2>Keys</h2>
      <p>The game shows Xbox buttons on screen. Each one is listed here with its key. Click a key to change it.</p>
      <dl className="cod-keys cod-binds">
        {MOUSE_ACTIONS.map(([label, pad, button]) => <div key={label}><dt>{label}<small>{pad}</small></dt><dd><kbd>{button}</kbd></dd></div>)}
        {ACTIONS.map(({ id, label, pad }) => {
          const key = keyName(keyFor(controls.keys, id));
          return (
            <div key={id}>
              <dt>{label}{pad !== label && <small>{pad}</small>}</dt>
              <dd>
                <button type="button" aria-label={`${label}: ${key}`} aria-pressed={asking === id} onClick={() => ask(id)} onBlur={() => setAsking(null)}>
                  {asking === id ? 'Press a key' : key}
                </button>
              </dd>
            </div>
          );
        })}
      </dl>
      <p role="status">{note}</p>
      <p>The D-pad is for equipment and killstreaks. The mouse wheel also switches weapons, and its button throws a grenade. The arrow keys, Enter and Esc always work the menus. In full screen, Ctrl also crouches.</p>
      {Object.keys(controls.keys).length > 0 && (
        <div><button type="button" className="halo-btn" onClick={() => { setAsking(null); change({ keys: {} }); }}>Reset keys</button></div>
      )}
    </section>
  );
}
