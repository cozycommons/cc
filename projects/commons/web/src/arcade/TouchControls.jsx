import React, {useEffect, useRef} from 'react';
import ArcadeGlyph from './ArcadeGlyph';

// [action, accessible name]. Every action but hold draws its ArcadeGlyph; hold keeps its word.
const MOVEMENT = [['left', 'Move left'], ['soft', 'Soft drop'], ['right', 'Move right']];
const ACTIONS = [['hold', 'Hold'], ['hard', 'Hard drop'], ['ccw', 'Rotate left'], ['cw', 'Rotate right']];

// A touch synthesized as down/up in one browser frame can miss the movie's input tick.
const MIN_TAP_MS = 50;

export default function TouchControls({targets, onInput, haptics}) {
  const pointers = useRef(new Map());
  const root = useRef(null);
  const send = useRef(onInput);
  send.current = onInput;

  function begin(id, action, button) {
    if (pointers.current.has(id) ||
        [...pointers.current.values()].some(press => press.action === action)) return false;
    pointers.current.set(id, {action, button, at: performance.now(), timer: null});
    button.dataset.held = '';
    send.current(action, true);
    return true;
  }

  function release(id, finishTap = false) {
    const press = pointers.current.get(id);
    if (!press) return;
    const remaining = MIN_TAP_MS - (performance.now() - press.at);
    if (finishTap && remaining > 0) {
      press.timer ??= window.setTimeout(() => release(id), remaining);
      return;
    }
    if (press.timer !== null) window.clearTimeout(press.timer);
    pointers.current.delete(id);
    delete press.button.dataset.held;
    send.current(press.action, false);
  }
  useEffect(() => {
    const reset = () => {for (const id of pointers.current.keys()) release(id);};
    const hidden = () => {if (document.hidden) reset();};
    const element = root.current;
    // Non-passive touchstart stops mobile Safari from shifting focus out of the game frame on tap.
    const blockTouch = event => {if (event.cancelable) event.preventDefault();};
    element?.addEventListener('touchstart', blockTouch, {passive: false});
    window.addEventListener('pagehide', reset);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      reset();
      element?.removeEventListener('touchstart', blockTouch);
      window.removeEventListener('pagehide', reset);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, []);

  function group(entries, side) {
    return <div className={'arcade-pad arcade-pad--' + side}>
      {entries.filter(([action]) => targets[action]).map(([action, label]) => <button
        key={action} type="button" tabIndex={-1} aria-label={label} data-action={action}
        onContextMenu={event => event.preventDefault()}
        onMouseDown={event => event.preventDefault()}
        onPointerDown={event => {
          if (event.button !== 0) return;
          event.preventDefault();
          const button = event.currentTarget;
          if (!begin(event.pointerId, action, button)) return;
          button.setPointerCapture?.(event.pointerId);
          if (haptics) navigator.vibrate?.(8);
        }}
        onPointerUp={event => release(event.pointerId, true)}
        onPointerCancel={event => release(event.pointerId)}
        onLostPointerCapture={event => {
          // Pointerup implicitly drops capture; let a short tap finish its pulse.
          if (pointers.current.get(event.pointerId)?.timer === null) release(event.pointerId);
        }}
        onClick={event => {
          // Screen readers and keyboard activations send a click without a pointer.
          if (event.detail !== 0) return;
          const id = 'activate:' + action;
          if (begin(id, action, event.currentTarget)) release(id, true);
        }}>
        {action === 'hold' ? <span aria-hidden="true">HOLD</span> : <ArcadeGlyph action={action} size={32}/>}
      </button>)}
    </div>;
  }

  return <div ref={root} className="arcade-touch" role="group" aria-label="On-screen controls"
    onMouseDown={event => event.preventDefault()}
    onPointerDown={event => {
      if (event.target === event.currentTarget || event.target.classList?.contains('arcade-pad')) event.preventDefault();
    }}>
    {group(MOVEMENT, 'movement')}{group(ACTIONS, 'actions')}
  </div>;
}
