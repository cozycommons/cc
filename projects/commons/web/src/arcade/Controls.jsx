import React, {useEffect, useRef, useState} from 'react';

// Extra inputs only: the game's own keys always keep working.
export const PRESETS = {
  arrows: {label: 'Game defaults', keys: {}},
  hhkb: {label: 'HHKB · J / K / L', keys: {left: 'KeyJ', right: 'KeyL', soft: 'KeyK'}},
  wasd: {label: 'WASD', keys: {left: 'KeyA', right: 'KeyD', soft: 'KeyS', hard: 'KeyW'}},
};
export const BOXHEAD_PRESETS = {
  solo: {
    label: 'Solo · WASD + Space',
    keys: {up: 'KeyW', down: 'KeyS', left: 'KeyA', right: 'KeyD', fire: 'Space', prev_weapon: 'KeyQ', next_weapon: 'KeyE'},
  },
  classic: {label: 'Classic 2P (Arrows)', keys: {}},
  ijkl: {
    label: 'IJKL + Space',
    keys: {up: 'KeyI', down: 'KeyK', left: 'KeyJ', right: 'KeyL', fire: 'Space', prev_weapon: 'KeyU', next_weapon: 'KeyO'},
  },
};
export const BOXHEAD_ZW_PRESETS = {
  solo: {
    label: 'WASD + Q / E',
    keys: {up: 'KeyW', down: 'KeyS', left: 'KeyA', right: 'KeyD', prev_weapon: 'KeyQ', next_weapon: 'KeyE'},
  },
  classic: {label: 'Classic (Arrows + Z/X)', keys: {}},
  ijkl: {
    label: 'IJKL + U / O',
    keys: {up: 'KeyI', down: 'KeyK', left: 'KeyJ', right: 'KeyL', prev_weapon: 'KeyU', next_weapon: 'KeyO'},
  },
};
export const BOXHEAD_CLASSIC_PRESETS = {
  solo: {
    label: 'WASD + Space',
    keys: {up: 'KeyW', down: 'KeyS', left: 'KeyA', right: 'KeyD'},
  },
  classic: {label: 'Classic (Arrows)', keys: {}},
  ijkl: {
    label: 'IJKL + Space',
    keys: {up: 'KeyI', down: 'KeyK', left: 'KeyJ', right: 'KeyL'},
  },
};
export function presetsFor(game) {
  if (game === 'boxhead-2play') return BOXHEAD_PRESETS;
  if (game === 'boxhead-zombie-wars') return BOXHEAD_ZW_PRESETS;
  if (game?.startsWith('boxhead-')) return BOXHEAD_CLASSIC_PRESETS;
  return PRESETS;
}
const ARROWS = {ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓'};
const PUNCTUATION = {Semicolon: ';', Equal: '=', Comma: ',', Minus: '-', Period: '.', Slash: '/', Backquote: '`',
  BracketLeft: '[', Backslash: '\\', BracketRight: ']', Quote: "'"};
// Standard gamepad layout names.
const BUTTONS = ['A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'Back', 'Start', 'L3', 'R3',
  'D-pad ↑', 'D-pad ↓', 'D-pad ←', 'D-pad →', 'Home'];
const PAD_CANCEL_BUTTONS = new Set([1, 8]); // B, Back
const PAD_CANCEL_HOLD_MS = 800;
const PAD_REBIND_TIMEOUT_MS = 6000;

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

function presetOf(keys, presets) {
  const same = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);
  return Object.keys(presets).find(name => same(presets[name].keys, keys)) ?? 'custom';
}

/** Click-to-bind table for one game's extra keys and gamepad buttons. */
export default function Controls({game, actions, binding, onChange}) {
  const presets = presetsFor(game);
  const [listening, setListening] = useState(null); // {action, kind: 'keys' | 'pad'}
  const [note, setNote] = useState('');
  const [confirmingClear, setConfirmingClear] = useState(false);
  const latest = useRef(binding);
  latest.current = binding;
  const clearTriggerRef = useRef(null);
  const clearCancelRef = useRef(null);
  const statusRef = useRef(null);
  const restoreClearFocus = useRef(false);
  const gameKeys = Object.fromEntries(actions.filter(action => action.game_key).map(action => [action.game_key, action]));
  const extras = Object.fromEntries(actions.filter(action => binding.keys[action.id]).map(action => [binding.keys[action.id], action]));
  const hasCustom = Object.keys(binding.keys).length > 0 || actions.some(action => binding.pad[action.id] != null);
  const showClearConfirm = confirmingClear && hasCustom;

  useEffect(() => {
    if (!hasCustom && confirmingClear) setConfirmingClear(false);
  }, [hasCustom, confirmingClear]);

  useEffect(() => {
    if (showClearConfirm) {
      clearCancelRef.current?.focus();
    } else if (restoreClearFocus.current) {
      restoreClearFocus.current = false;
      clearTriggerRef.current?.focus();
    }
  }, [showClearConfirm]);

  useEffect(() => {
    if (!showClearConfirm) return;
    const onKeyDown = event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      restoreClearFocus.current = true;
      setConfirmingClear(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [showClearConfirm]);

  function bind(kind, action, value) {
    setConfirmingClear(false);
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
    let active = true;
    const finishBind = button => {
      if (!active) return;
      active = false;
      const previous = actions.find(action => action.id !== listening.action && latest.current.pad[action.id] === button);
      if (previous) setNote(buttonLabel(button) + ' moved from ' + previous.name + '.');
      setListening(null);
      bind('pad', listening.action, button);
    };
    const cancelListening = message => {
      if (!active) return;
      active = false;
      setListening(null);
      if (message) setNote(message);
    };
    const cancel = event => {
      if (event.code !== 'Escape') return;
      event.preventDefault();
      if (!active) return;
      active = false;
      setListening(null);
      bind('pad', listening.action, null);
    };
    const timeoutId = setTimeout(() => {
      cancelListening('Timed out waiting for a gamepad button.');
    }, PAD_REBIND_TIMEOUT_MS);
    // Bind the first button that goes down after listening starts.
    // B (1) and Back (8) cancel if held for 800 ms, or bind on a quick release.
    const pads = () => [...(navigator.getGamepads?.() ?? [])].filter(Boolean);
    const isPressed = b => Boolean(b && (b.pressed || b.value > 0.5));
    const before = new Set(pads().flatMap(pad => pad.buttons.flatMap((b, i) => isPressed(b) ? [pad.index + ':' + i] : [])));
    let heldCancel = null;
    let frame;
    const poll = () => {
      if (!active) return;
      const currentPads = pads();
      const now = performance.now();
      if (heldCancel) {
        const pad = currentPads.find(p => p.index === heldCancel.padIndex);
        const stillHeld = pad ? isPressed(pad.buttons[heldCancel.button]) : false;
        if (stillHeld) {
          if (now - heldCancel.since >= PAD_CANCEL_HOLD_MS) {
            cancelListening('Cancelled.');
            return;
          }
        } else {
          const btn = heldCancel.button;
          heldCancel = null;
          finishBind(btn);
          return;
        }
      }
      for (const pad of currentPads) {
        for (let i = 0; i < pad.buttons.length; i += 1) {
          const key = pad.index + ':' + i;
          const down = isPressed(pad.buttons[i]);
          if (!down) {
            before.delete(key);
            continue;
          }
          if (before.has(key)) continue;
          if (PAD_CANCEL_BUTTONS.has(i)) {
            if (!heldCancel) heldCancel = {padIndex: pad.index, button: i, since: now};
            continue;
          }
          finishBind(i);
          return;
        }
      }
      frame = requestAnimationFrame(poll);
    };
    frame = requestAnimationFrame(poll);
    addEventListener('keydown', cancel, true);
    return () => {
      active = false;
      clearTimeout(timeoutId);
      cancelAnimationFrame(frame);
      removeEventListener('keydown', cancel, true);
    };
  }, [listening]);

  const start = (action, kind) => {
    setConfirmingClear(false);
    setNote('');
    setListening(listening?.action === action && listening.kind === kind ? null : {action, kind});
  };
  const preset = presetOf(binding.keys, presets);
  return <section className="arcade-controls" aria-label="Controls">
    <div className="arcade-presets" role="group" aria-label="Keyboard presets">
      {Object.entries(presets).map(([name, value]) => <button type="button" key={name} aria-pressed={name === preset} onClick={() => {
        setConfirmingClear(false);
        const collision = Object.keys(value.keys).find(action => gameKeys[value.keys[action]] && gameKeys[value.keys[action]].id !== action);
        if (collision) return setNote(keyLabel(value.keys[collision]) + " is already one of the game's controls.");
        setListening(null); setNote('');
        onChange({...binding, keys: Object.fromEntries(Object.entries(value.keys).filter(([, code]) => !gameKeys[code]))});
      }}>{value.label}</button>)}
    </div>
    <div className="arcade-keyboard" role="group" aria-label="Keyboard map">
      {keyboardRows.map((row, index) => <div className="arcade-key-row" key={index}>
        {row.map(code => {
          const defaultOwner = gameKeys[code];
          const extraOwner = extras[code];
          const owner = extraOwner || defaultOwner;
          const boundKind = extraOwner ? 'extra' : defaultOwner ? 'game' : undefined;
          const kindText = extraOwner ? 'Extra key' : 'Game default';
          const title = owner ? `${owner.name} (${kindText})` : undefined;
          return listening?.kind === 'keys' ? <button type="button" key={code} data-code={code}
            data-bound={boundKind} aria-label={keyLabel(code) + (owner ? `, ${owner.name} (${kindText})` : '')}
            title={title}
            onClick={() => pickKey(listening.action, code)}>{keyLabel(code)}</button>
            : <kbd key={code} data-code={code} data-bound={boundKind}
              title={title}>{keyLabel(code)}</kbd>;
        })}
      </div>)}
    </div>
    <div className="arcade-bind-list">
      <div className="arcade-bind-head" aria-hidden="true"><span>Action</span><span>Game key</span><span>Your key</span><span>Gamepad</span></div>
      {actions.map(({id, name, game_key}) => <div className="arcade-bind-row" key={id}>
        <span>{name}</span><kbd title={game_key ? `Game default: ${keyLabel(game_key)}` : undefined}>{keyLabel(game_key)}</kbd>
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
    <div className="controls-foot">
      <p ref={statusRef} tabIndex={-1} role="status">{note || (listening?.kind === 'pad' ? 'Press a button, hold B or Back to cancel, or press Escape to clear.' : listening ? 'Escape clears it.' : '')}</p>
      {hasCustom && (showClearConfirm ? (
        <div className="controls-confirm">
          <span>Clear all your keys and buttons for this game?</span>
          <button type="button" className="controls-confirm-danger" data-agent-confirm="Clear all extra keys and gamepad buttons for this game" onClick={() => {
            setListening(null);
            setConfirmingClear(false);
            setNote('Cleared.');
            onChange({...binding, keys: {}, pad: {}});
            statusRef.current?.focus();
          }}>Clear all</button>
          <button ref={clearCancelRef} type="button" onClick={() => {
            restoreClearFocus.current = true;
            setConfirmingClear(false);
          }}>Cancel</button>
        </div>
      ) : (
        <button ref={clearTriggerRef} type="button" className="controls-reset-btn" onClick={() => {
          setListening(null);
          setConfirmingClear(true);
        }}>
          Clear my keys
        </button>
      ))}
    </div>
  </section>;
}
