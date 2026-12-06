import React, {useEffect, useRef, useState} from 'react';

// Extra inputs only: the game's own keys always keep working.
export const PRESETS = {
  arrows: {label: 'Game defaults', keys: {}},
  hhkb: {label: 'HHKB · J / K / L', keys: {left: 'KeyJ', right: 'KeyL', soft: 'KeyK'}},
  wasd: {label: 'WASD', keys: {left: 'KeyA', right: 'KeyD', soft: 'KeyS', hard: 'KeyW'}},
};
const ARROWS = {ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓'};
const PUNCTUATION = {Semicolon: ';', Equal: '=', Comma: ',', Minus: '-', Period: '.', Slash: '/', Backquote: '`',
  BracketLeft: '[', Backslash: '\\', BracketRight: ']', Quote: "'"};
// Standard gamepad layout names.
const BUTTONS = ['A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'Back', 'Start', 'L3', 'R3',
  'D-pad ↑', 'D-pad ↓', 'D-pad ←', 'D-pad →', 'Home'];

export function keyLabel(code) {
  if (!code) return '—';
  if (ARROWS[code]) return ARROWS[code];
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^(Digit|Numpad)\d$/.test(code)) return code.slice(-1);
  return PUNCTUATION[code] ?? code.replace(/^(Shift|Control|Alt|Meta)(Left|Right)$/, '$1');
}
export const buttonLabel = button => button == null ? '—' : BUTTONS[button] ?? 'Button ' + button;

const keyboardRows = [
  [...'QWERTYUIOP'].map(c => 'Key' + c),
  [...'ASDFGHJKL'].map(c => 'Key' + c),
  [...'ZXCVBNM'].map(c => 'Key' + c),
  ['ShiftLeft', 'Space', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'ArrowRight'],
];

function presetOf(keys) {
  const same = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);
  return Object.keys(PRESETS).find(name => same(PRESETS[name].keys, keys)) ?? 'custom';
}

/** Click-to-bind table for one game's extra keys and gamepad buttons. */
export default function Controls({actions, binding, onChange}) {
  const [listening, setListening] = useState(null); // {action, kind: 'keys' | 'pad'}
  const [note, setNote] = useState('');
  const latest = useRef(binding);
  latest.current = binding;
  const gameKeys = Object.fromEntries(actions.filter(action => action.game_key).map(action => [action.game_key, action]));
  const extras = Object.fromEntries(actions.filter(action => binding.keys[action.id]).map(action => [binding.keys[action.id], action]));

  function bind(kind, action, value) {
    const current = {...latest.current[kind]};
    for (const [other, bound] of Object.entries(current)) if (bound === value) delete current[other];
    if (value == null) delete current[action]; else current[action] = value;
    onChange({...latest.current, [kind]: current});
  }
  function pickKey(action, code) {
    setListening(null);
    if (code === 'Escape') return bind('keys', action, null);
    const game = gameKeys[code];
    if (game) return setNote(keyLabel(code) + " is already the game's key for " + game.name + '.');
    const extra = extras[code];
    if (extra && extra.id !== action) return setNote(keyLabel(code) + ' is bound to ' + extra.name + '. Clear that binding first.');
    if (!/^[A-Za-z0-9]{1,24}$/.test(code) || code === 'Unidentified') return setNote('That key is not available to Arcade.');
    setNote('');
    bind('keys', action, code);
  }

  useEffect(() => {
    if (listening?.kind !== 'keys') return;
    const receive = event => {
      if (event.repeat || event.code === 'Tab' || event.metaKey || event.ctrlKey) return;
      event.preventDefault(); event.stopImmediatePropagation();
      pickKey(listening.action, event.code);
    };
    addEventListener('keydown', receive, true);
    return () => removeEventListener('keydown', receive, true);
  }, [listening]);
  useEffect(() => {
    if (listening?.kind !== 'pad') return;
    const cancel = event => {
      if (event.code !== 'Escape') return;
      event.preventDefault(); setListening(null); bind('pad', listening.action, null);
    };
    // Bind the first button that goes down after listening starts.
    const pads = () => [...(navigator.getGamepads?.() ?? [])].filter(Boolean);
    const before = new Set(pads().flatMap(pad => pad.buttons.flatMap((b, i) => b.pressed ? [pad.index + ':' + i] : [])));
    let frame;
    const poll = () => {
      for (const pad of pads()) {
        const button = pad.buttons.findIndex((b, i) => b.pressed && !before.has(pad.index + ':' + i));
        if (button >= 0) {
          const previous = actions.find(action => action.id !== listening.action && latest.current.pad[action.id] === button);
          if (previous) setNote(buttonLabel(button) + ' moved from ' + previous.name + '.');
          setListening(null); bind('pad', listening.action, button); return;
        }
        pad.buttons.forEach((b, i) => { if (!b.pressed) before.delete(pad.index + ':' + i); });
      }
      frame = requestAnimationFrame(poll);
    };
    frame = requestAnimationFrame(poll);
    addEventListener('keydown', cancel, true);
    return () => { cancelAnimationFrame(frame); removeEventListener('keydown', cancel, true); };
  }, [listening]);

  const start = (action, kind) => {
    setNote('');
    setListening(listening?.action === action && listening.kind === kind ? null : {action, kind});
  };
  const preset = presetOf(binding.keys);
  return <section className="arcade-controls" aria-label="Controls">
    <div className="arcade-presets" role="group" aria-label="Keyboard presets">
      {Object.entries(PRESETS).map(([name, value]) => <button type="button" key={name} aria-pressed={name === preset} onClick={() => {
        const collision = Object.keys(value.keys).find(action => gameKeys[value.keys[action]] && gameKeys[value.keys[action]].id !== action);
        if (collision) return setNote(keyLabel(value.keys[collision]) + " is already one of the game's controls.");
        setListening(null); setNote('');
        onChange({...binding, keys: Object.fromEntries(Object.entries(value.keys).filter(([, code]) => !gameKeys[code]))});
      }}>{value.label}</button>)}
    </div>
    <div className="arcade-keyboard" role="group" aria-label="Keyboard map">
      {keyboardRows.map((row, index) => <div className="arcade-key-row" key={index}>
        {row.map(code => {
          const owner = gameKeys[code] || extras[code];
          return listening?.kind === 'keys' ? <button type="button" key={code} data-code={code}
            data-bound={owner ? '' : undefined} aria-label={code + (owner ? ', ' + owner.name : '')}
            onClick={() => pickKey(listening.action, code)}>{keyLabel(code)}</button>
            : <kbd key={code} data-code={code} data-bound={owner ? '' : undefined}
              title={owner?.name}>{keyLabel(code)}</kbd>;
        })}
      </div>)}
    </div>
    <div className="arcade-bind-list">
      <div className="arcade-bind-head" aria-hidden="true"><span>Action</span><span>Game key</span><span>Extra key</span><span>Gamepad</span></div>
      {actions.map(({id, name, game_key}) => <div className="arcade-bind-row" key={id}>
        <span>{name}</span><kbd>{keyLabel(game_key)}</kbd>
        {['keys', 'pad'].map(kind => {
          const active = listening?.action === id && listening.kind === kind;
          const value = binding[kind][id];
          return <button key={kind} type="button" className={active ? 'listening' : undefined}
            aria-label={(kind === 'keys' ? 'Extra key' : 'Gamepad button') + ' for ' + name}
            aria-pressed={active} data-empty={value == null || undefined} onClick={() => start(id, kind)}>
            {active ? (kind === 'keys' ? 'Press a key…' : 'Press a button…') : value == null ? 'Set' : kind === 'keys' ? keyLabel(value) : buttonLabel(value)}
          </button>;
        })}
      </div>)}
    </div>
    <p role="status">{note || (listening ? 'Press a key or button. Escape clears the binding.' : 'Choose an action to bind a key or controller button.')}</p>
  </section>;
}
