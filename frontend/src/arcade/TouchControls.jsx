import React, {useEffect, useRef} from 'react';
import ArcadeGlyph from './ArcadeGlyph';

// [action, accessible name]. Every action but hold draws its ArcadeGlyph; hold keeps its word.
const MOVEMENT = [['left', 'Move left'], ['soft', 'Soft drop'], ['right', 'Move right']];
const ACTIONS = [['hold', 'Hold'], ['hard', 'Hard drop'], ['ccw', 'Rotate left'], ['cw', 'Rotate right']];

export default function TouchControls({targets, onInput, haptics}) {
  const pointers = useRef(new Map());
  const send = useRef(onInput);
  send.current = onInput;

  function release(id) {
    const press = pointers.current.get(id);
    if (!press) return;
    pointers.current.delete(id);
    delete press.button.dataset.held;
    send.current(press.action, false);
  }
  useEffect(() => {
    const reset = () => {for (const id of pointers.current.keys()) release(id);};
    const hidden = () => {if (document.hidden) reset();};
    window.addEventListener('pagehide', reset);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      reset();
      window.removeEventListener('pagehide', reset);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, []);

  function group(entries, side) {
    return <div className={'arcade-pad arcade-pad--' + side}>
      {entries.filter(([action]) => targets[action]).map(([action, label]) => <button
        key={action} type="button" aria-label={label} data-action={action}
        onContextMenu={event => event.preventDefault()}
        onPointerDown={event => {
          if (event.button !== 0) return;
          event.preventDefault();
          if (pointers.current.has(event.pointerId) ||
              [...pointers.current.values()].some(press => press.action === action)) return;
          const button = event.currentTarget;
          button.setPointerCapture?.(event.pointerId);
          pointers.current.set(event.pointerId, {action, button});
          button.dataset.held = '';
          send.current(action, true);
          if (haptics) navigator.vibrate?.(8);
        }}
        onPointerUp={event => release(event.pointerId)}
        onPointerCancel={event => release(event.pointerId)}
        onLostPointerCapture={event => release(event.pointerId)}
        onClick={event => {
          // Screen readers and keyboard activations send a click without a pointer.
          if (event.detail === 0) {send.current(action, true); send.current(action, false);}
        }}>
        {action === 'hold' ? <span aria-hidden="true">HOLD</span> : <ArcadeGlyph action={action} size={32}/>}
      </button>)}
    </div>;
  }

  return <div className="arcade-touch" role="group" aria-label="On-screen controls">
    {group(MOVEMENT, 'movement')}{group(ACTIONS, 'actions')}
  </div>;
}
