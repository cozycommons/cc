import React, {useEffect, useEffectEvent, useRef, useState} from 'react';
import ArcadeGlyph from './ArcadeGlyph';

// [action, accessible name, text fallback].
const TETRIS_MOVEMENT = [['left', 'Move left'], ['soft', 'Soft drop'], ['right', 'Move right']];
const TETRIS_ACTIONS = [['hold', 'Hold', 'HOLD'], ['hard', 'Hard drop'], ['ccw', 'Rotate left'], ['cw', 'Rotate right']];
const BOXHEAD_MOVEMENT = [['up', 'Move up'], ['left', 'Move left'], ['down', 'Move down'], ['right', 'Move right']];
const BOXHEAD_TOOLS = [['prev_weapon', 'Prev weapon', 'PREV'], ['next_weapon', 'Next weapon', 'NEXT'], ['pause', 'Pause', 'PAUSE']];

const SHOOTER_MOVEMENT = [
  ['pause', 'Pause', 'Pause'], ['crouch', 'Crouch', 'Crouch'], ['pickup', 'Pick up', 'Pick up'],
  ['left', 'Move left'], ['right', 'Move right'],
];
const SHOOTER_ACTIONS = [
  ['adrenaline', 'Adrenaline', 'Adrenaline'], ['scoreboard', 'Scoreboard', 'Scores'], ['orders', 'Squad orders', 'Orders'],
  ['reload', 'Reload', 'Reload'], ['killstreak', 'Killstreak', 'Streak'], ['swap', 'Swap weapon', 'Swap'], ['jump', 'Jump', 'Jump'],
];

// A touch synthesized as down/up in one browser frame can miss the movie's input tick.
const MIN_TAP_MS = 50;
const STICK_DEADZONE = 0.24;
const AUTO_AIM_HOLD_MS = 180;
const AUTO_AIM_TAP_MS = 95;

export default function TouchControls({targets, onInput, onAim, haptics}) {
  const pointers = useRef(new Map());
  const root = useRef(null);
  const stickPointer = useRef(null);
  const stickDirs = useRef(new Set());
  const stickEl = useRef(null);
  const [knob, setKnob] = useState({x: 0, y: 0, active: false});

  const aimPointer = useRef(null);
  const aimEl = useRef(null);
  const aimState = useRef({dragged: false, holdTimer: null, tapTimer: null, firing: false, autoAim: false});
  const [aimKnob, setAimKnob] = useState({x: 0, y: 0, active: false, autoAim: false});

  const send = useRef(onInput);
  send.current = onInput;
  const sendAim = useRef(onAim);
  sendAim.current = onAim;

  function emitAim(next) {
    const prevFiring = aimState.current.firing;
    aimState.current.firing = next.firing;
    aimState.current.autoAim = next.autoAim;
    if (sendAim.current) {
      sendAim.current(next);
    } else if (next.firing !== prevFiring) {
      send.current('fire', next.firing);
    }
  }

  function clearAimTimers() {
    if (aimState.current.holdTimer !== null) {
      window.clearTimeout(aimState.current.holdTimer);
      aimState.current.holdTimer = null;
    }
    if (aimState.current.tapTimer !== null) {
      window.clearTimeout(aimState.current.tapTimer);
      aimState.current.tapTimer = null;
    }
  }

  function begin(id, action, button) {
    if (pointers.current.has(id) ||
        [...pointers.current.values()].some(press => press.action === action)) return false;
    pointers.current.set(id, {action, button, at: performance.now(), timer: null});
    if (button) button.dataset.held = '';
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
    if (press.button) delete press.button.dataset.held;
    send.current(press.action, false);
  }

  function syncStickDirs(next) {
    for (const dir of next) {
      if (!stickDirs.current.has(dir) && targets[dir]) {
        stickDirs.current.add(dir);
        send.current(dir, true);
      }
    }
    for (const dir of stickDirs.current) {
      if (!next.has(dir)) {
        stickDirs.current.delete(dir);
        send.current(dir, false);
      }
    }
  }

  function updateStick(clientX, clientY) {
    const el = stickEl.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const radius = Math.max(24, Math.min(rect.width, rect.height) / 2);
    const dx = clientX - (rect.left + rect.width / 2);
    const dy = clientY - (rect.top + rect.height / 2);
    const dist = Math.hypot(dx, dy);
    const clamped = Math.min(dist, radius * 0.72);
    const angle = dist > 0 ? Math.atan2(dy, dx) : 0;
    setKnob({x: Math.cos(angle) * clamped, y: Math.sin(angle) * clamped, active: true});
    const next = new Set();
    if (dist / radius >= STICK_DEADZONE) {
      const nx = dx / dist;
      const ny = dy / dist;
      // 8-way sectors (~22.5 deg deadband per cardinal/diagonal) so diagonal kiting feels natural.
      if (nx < -0.38) next.add('left');
      if (nx > 0.38) next.add('right');
      if (ny < -0.38) next.add('up');
      if (ny > 0.38) next.add('down');
    }
    syncStickDirs(next);
  }

  function releaseStick() {
    stickPointer.current = null;
    syncStickDirs(new Set());
    setKnob({x: 0, y: 0, active: false});
  }

  function updateAimStick(clientX, clientY) {
    const el = aimEl.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const radius = Math.max(24, Math.min(rect.width, rect.height) / 2);
    const dx = clientX - (rect.left + rect.width / 2);
    const dy = clientY - (rect.top + rect.height / 2);
    const dist = Math.hypot(dx, dy);
    const clamped = Math.min(dist, radius * 0.72);
    const angle = dist > 0 ? Math.atan2(dy, dx) : 0;
    if (dist / radius >= STICK_DEADZONE) {
      if (aimState.current.holdTimer !== null) {
        window.clearTimeout(aimState.current.holdTimer);
        aimState.current.holdTimer = null;
      }
      aimState.current.dragged = true;
      setAimKnob({x: Math.cos(angle) * clamped, y: Math.sin(angle) * clamped, active: true, autoAim: false});
      emitAim({dx: dx / dist, dy: dy / dist, firing: true, autoAim: false});
    } else if (aimState.current.dragged) {
      setAimKnob({x: Math.cos(angle) * clamped, y: Math.sin(angle) * clamped, active: true, autoAim: false});
      emitAim({dx: 0, dy: 0, firing: false, autoAim: false});
    } else {
      setAimKnob({x: Math.cos(angle) * clamped, y: Math.sin(angle) * clamped, active: true, autoAim: aimState.current.autoAim});
    }
  }

  function releaseAimStick(canceled = false) {
    const wasActive = aimPointer.current !== null;
    const wasDragged = aimState.current.dragged;
    const wasHoldingAuto = aimState.current.autoAim;
    aimPointer.current = null;
    aimState.current.dragged = false;
    if (aimState.current.holdTimer !== null) {
      window.clearTimeout(aimState.current.holdTimer);
      aimState.current.holdTimer = null;
    }
    if (!wasActive) return;
    if (!canceled && !wasDragged && !wasHoldingAuto) {
      // Quick tap inside deadzone: Brawl Stars auto-aim snap toward closest zombie + fire pulse.
      if (aimState.current.tapTimer !== null) window.clearTimeout(aimState.current.tapTimer);
      setAimKnob({x: 0, y: 0, active: false, autoAim: true});
      emitAim({dx: 0, dy: 0, firing: true, autoAim: true});
      if (haptics) navigator.vibrate?.(10);
      aimState.current.tapTimer = window.setTimeout(() => {
        aimState.current.tapTimer = null;
        setAimKnob({x: 0, y: 0, active: false, autoAim: false});
        emitAim({dx: 0, dy: 0, firing: false, autoAim: false});
      }, AUTO_AIM_TAP_MS);
      return;
    }
    clearAimTimers();
    setAimKnob({x: 0, y: 0, active: false, autoAim: false});
    emitAim({dx: 0, dy: 0, firing: false, autoAim: false});
  }

  const reset = useEffectEvent(() => {
    for (const id of pointers.current.keys()) release(id);
    releaseStick();
    clearAimTimers();
    aimPointer.current = null;
    aimState.current.dragged = false;
    if (aimState.current.firing || aimState.current.autoAim) {
      emitAim({dx: 0, dy: 0, firing: false, autoAim: false});
    }
    setAimKnob({x: 0, y: 0, active: false, autoAim: false});
  });

  useEffect(() => {
    let blurTimer;
    const cancelBlur = () => window.clearTimeout(blurTimer);
    const blur = () => {
      cancelBlur();
      // The parent blurs before the browser reports focus inside the game iframe.
      blurTimer = window.setTimeout(() => {
        if (document.hasFocus() && document.activeElement?.tagName === 'IFRAME') return;
        reset();
      }, 0);
    };
    const hidden = () => {if (document.hidden) reset();};
    const element = root.current;
    // Non-passive touchstart stops mobile Safari from shifting focus out of the game frame on tap.
    const blockTouch = event => {if (event.cancelable) event.preventDefault();};
    element?.addEventListener('touchstart', blockTouch, {passive: false});
    window.addEventListener('blur', blur);
    window.addEventListener('focus', cancelBlur);
    window.addEventListener('pagehide', reset);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      cancelBlur();
      reset();
      element?.removeEventListener('touchstart', blockTouch);
      window.removeEventListener('blur', blur);
      window.removeEventListener('focus', cancelBlur);
      window.removeEventListener('pagehide', reset);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, []);

  const isBoxhead = Boolean(targets?.fire);
  const isShooter = Boolean(targets?.jump);
  const movement = isBoxhead ? BOXHEAD_MOVEMENT : isShooter ? SHOOTER_MOVEMENT : TETRIS_MOVEMENT;
  const actions = isBoxhead ? BOXHEAD_TOOLS : isShooter ? SHOOTER_ACTIONS : TETRIS_ACTIONS;

  function renderButton([action, label, text]) {
    return <button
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
      {text ? <span aria-hidden="true">{text}</span> : <ArcadeGlyph action={action} size={32}/>}
    </button>;
  }

  function group(entries, side) {
    return <div className={'arcade-pad arcade-pad--' + side}>
      {entries.filter(([action]) => targets[action]).map(renderButton)}
    </div>;
  }

  return <div ref={root} className="arcade-touch" data-layout={isBoxhead ? 'boxhead' : isShooter ? 'shooter' : undefined} role="group" aria-label="On-screen controls"
    onMouseDown={event => event.preventDefault()}
    onPointerDown={event => {
      if (event.target === event.currentTarget || event.target.classList?.contains('arcade-pad')) event.preventDefault();
    }}>
    {isBoxhead ? <>
      <div className="arcade-pad arcade-pad--movement arcade-pad--stick">
        <div ref={stickEl} className="arcade-stick" data-active={knob.active || undefined}
          aria-label="8-way movement stick"
          onContextMenu={event => event.preventDefault()}
          onPointerDown={event => {
            if (event.button !== 0 || stickPointer.current !== null) return;
            if (event.target.closest('button')) return;
            event.preventDefault();
            stickPointer.current = event.pointerId;
            event.currentTarget.setPointerCapture?.(event.pointerId);
            updateStick(event.clientX, event.clientY);
            if (haptics) navigator.vibrate?.(6);
          }}
          onPointerMove={event => {
            if (stickPointer.current !== event.pointerId) return;
            updateStick(event.clientX, event.clientY);
          }}
          onPointerUp={event => {
            if (stickPointer.current === event.pointerId) releaseStick();
          }}
          onPointerCancel={event => {
            if (stickPointer.current === event.pointerId) releaseStick();
          }}
          onLostPointerCapture={event => {
            if (stickPointer.current === event.pointerId) releaseStick();
          }}>
          <span className="arcade-stick-knob" aria-hidden="true"
            style={{transform: `translate(${knob.x.toFixed(1)}px, ${knob.y.toFixed(1)}px)`}} />
          {movement.filter(([action]) => targets[action]).map(renderButton)}
        </div>
      </div>
      <div className="arcade-pad arcade-pad--actions arcade-pad--aim">
        <div className="arcade-aim-tools">
          {actions.filter(([action]) => action === 'prev_weapon' || action === 'next_weapon' || targets[action]).map(renderButton)}
        </div>
        <div ref={aimEl} className="arcade-stick arcade-stick--aim"
          data-active={aimKnob.active || undefined}
          data-autoaim={aimKnob.autoAim || undefined}
          aria-label="Aim and shoot stick"
          onContextMenu={event => event.preventDefault()}
          onPointerDown={event => {
            if (event.button !== 0 || aimPointer.current !== null) return;
            event.preventDefault();
            clearAimTimers();
            aimPointer.current = event.pointerId;
            aimState.current.dragged = false;
            event.currentTarget.setPointerCapture?.(event.pointerId);
            updateAimStick(event.clientX, event.clientY);
            if (!aimState.current.dragged) {
              aimState.current.holdTimer = window.setTimeout(() => {
                aimState.current.holdTimer = null;
                if (aimPointer.current !== null && !aimState.current.dragged) {
                  setAimKnob(prev => ({...prev, active: true, autoAim: true}));
                  emitAim({dx: 0, dy: 0, firing: true, autoAim: true});
                  if (haptics) navigator.vibrate?.(8);
                }
              }, AUTO_AIM_HOLD_MS);
            } else if (haptics) {
              navigator.vibrate?.(6);
            }
          }}
          onPointerMove={event => {
            if (aimPointer.current !== event.pointerId) return;
            updateAimStick(event.clientX, event.clientY);
          }}
          onPointerUp={event => {
            if (aimPointer.current === event.pointerId) releaseAimStick(false);
          }}
          onPointerCancel={event => {
            if (aimPointer.current === event.pointerId) releaseAimStick(true);
          }}
          onLostPointerCapture={event => {
            if (aimPointer.current === event.pointerId) releaseAimStick(false);
          }}>
          <span className="arcade-stick-knob arcade-stick-knob--aim" aria-hidden="true"
            style={{transform: `translate(${aimKnob.x.toFixed(1)}px, ${aimKnob.y.toFixed(1)}px)`}}>
            <ArcadeGlyph action="fire" size={24} />
          </span>
          <button type="button" tabIndex={-1} className="arcade-aim-sr" aria-label="Shoot / Use" data-action="fire"
            onMouseDown={event => event.preventDefault()}
            onClick={event => {
              if (event.detail !== 0) return;
              clearAimTimers();
              emitAim({dx: 0, dy: 0, firing: true, autoAim: true});
              aimState.current.tapTimer = window.setTimeout(() => {
                aimState.current.tapTimer = null;
                emitAim({dx: 0, dy: 0, firing: false, autoAim: false});
              }, AUTO_AIM_TAP_MS);
            }} />
          <span className="arcade-aim-hint" aria-hidden="true">TAP AUTO · DRAG AIM</span>
        </div>
      </div>
    </> : <>
      {group(movement, 'movement')}
      {group(actions, 'actions')}
    </>}
  </div>;
}
