import React, { useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCouchGamepads } from './useCouchGamepads.js';
import { useCouchGamepads as haloReexport } from './haloGamepads.js';

function makePad(index, { id = `Controller ${index + 1}`, buttons = {}, axes = [0, 0, 0, 0] } = {}) {
  const list = Array.from({ length: 16 }, (_, idx) => ({
    pressed: Boolean(buttons[idx]),
    value: buttons[idx] ? 1 : 0,
  }));
  return { index, id, connected: true, buttons: list, axes };
}

describe('useCouchGamepads', () => {
  let rafQueue = [];
  let nowMs = 1000;
  let currentPads = [];
  let origGetGamepads;

  function stepFrame(dt = 200) {
    nowMs += dt;
    const queued = rafQueue.splice(0, rafQueue.length);
    act(() => {
      for (const cb of queued) cb(nowMs);
    });
  }

  function setPads(pads) {
    currentPads = pads;
  }

  beforeEach(() => {
    rafQueue = [];
    nowMs = 1000;
    currentPads = [];
    origGetGamepads = navigator.getGamepads;
    Object.defineProperty(navigator, 'getGamepads', {
      configurable: true,
      value: () => currentPads,
    });
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.couch;
    delete document.documentElement.dataset.couchFocus;
    vi.restoreAllMocks();
    Object.defineProperty(navigator, 'getGamepads', {
      configurable: true,
      value: origGetGamepads,
    });
  });

  it('toggles documentElement.dataset.couch when gamepads connect/navigate and clears only on unmount with zero pads', () => {
    delete document.documentElement.dataset.couch;
    function Harness({ active = true }) {
      const rootRef = useRef(null);
      useCouchGamepads({ active, rootRef });
      return (
        <div ref={rootRef}>
          <button type="button">Play</button>
        </div>
      );
    }

    // No gamepads: desktop data-couch stays unset.
    const { rerender, unmount } = render(<Harness />);
    expect(document.documentElement.dataset.couch).toBeUndefined();

    // Connecting a gamepad sets data-couch="true".
    setPads([makePad(0)]);
    act(() => {
      window.dispatchEvent(new Event('gamepadconnected'));
    });
    expect(document.documentElement.dataset.couch).toBe('true');

    // Pausing couch nav (e.g. opening a drawer) while pad is connected keeps data-couch="true".
    rerender(<Harness active={false} />);
    expect(document.documentElement.dataset.couch).toBe('true');

    // Unmounting while pad is still connected preserves data-couch="true" across route transitions.
    unmount();
    expect(document.documentElement.dataset.couch).toBe('true');

    // Re-mounting then disconnecting all pads and unmounting clears data-couch.
    const second = render(<Harness />);
    setPads([]);
    act(() => {
      window.dispatchEvent(new Event('gamepaddisconnected'));
    });
    second.unmount();
    expect(document.documentElement.dataset.couch).toBeUndefined();
  });

  it('re-exports useCouchGamepads from haloGamepads.js for compatibility', () => {
    expect(haloReexport).toBe(useCouchGamepads);
  });

  it('polls all connected gamepads (slots 0-3), not just Pad 0, and exposes count/anyConnected', () => {
    const clicked = vi.fn();
    setPads([
      makePad(0, { id: 'Xbox Wireless Controller (STANDARD GAMEPAD)' }),
      null,
      makePad(2, { id: 'DualSense Wireless Controller' }),
    ]);

    function Harness() {
      const rootRef = useRef(null);
      const { pads, count, anyConnected } = useCouchGamepads({ active: true, rootRef });
      return (
        <div ref={rootRef}>
          <span data-testid="badge">{`${count}:${anyConnected}:${pads.map((p) => `P${p.slot}`).join(',')}`}</span>
          <button type="button" onClick={() => clicked('first')}>First</button>
          <button type="button" onClick={() => clicked('second')}>Second</button>
        </div>
      );
    }

    render(<Harness />);
    expect(screen.getByTestId('badge').textContent).toBe('2:true:P1,P2');

    // Pad 0 stays idle while Pad 2 presses D-pad Down then A.
    setPads([
      makePad(0),
      null,
      makePad(2, { buttons: { 13: true } }),
    ]);
    stepFrame(200);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First' }));

    setPads([makePad(0), null, makePad(2)]);
    stepFrame(50);

    setPads([makePad(0), null, makePad(2, { buttons: { 13: true } })]);
    stepFrame(50);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Second' }));

    setPads([makePad(0), null, makePad(2, { buttons: { 0: true } })]);
    stepFrame(50);
    expect(clicked).toHaveBeenCalledWith('second');
  });

  it('traverses tabs, radios, selects, checkboxes, links, inputs, and summary, and steps tabs/selects with LB/RB', () => {
    const onTab = vi.fn();
    const onSelect = vi.fn();
    setPads([makePad(0)]);

    function Harness() {
      const rootRef = useRef(null);
      const [tab, setTab] = useState('play');
      const [map, setMap] = useState('a');
      const [checked, setChecked] = useState(false);
      useCouchGamepads({ active: true, rootRef });
      return (
        <div ref={rootRef}>
          <div role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'play'} onClick={() => { setTab('play'); onTab('play'); }}>Play</button>
            <button type="button" role="tab" aria-selected={tab === 'controls'} onClick={() => { setTab('controls'); onTab('controls'); }}>Controls</button>
          </div>
          <a href="#rules">Rules</a>
          <select aria-label="Map" value={map} onChange={(e) => { setMap(e.target.value); onSelect(e.target.value); }}>
            <option value="a">Alpha</option>
            <option value="b">Beta</option>
            <option value="c">Gamma</option>
          </select>
          <input type="checkbox" aria-label="Toggle" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
          <details>
            <summary>More</summary>
            <button type="button">Hidden inside closed details</button>
          </details>
          <button type="button" disabled>Disabled</button>
        </div>
      );
    }

    render(<Harness />);

    // RB steps from Play tab to Controls tab.
    setPads([makePad(0, { buttons: { 5: true } })]);
    stepFrame(50);
    expect(onTab).toHaveBeenCalledWith('controls');

    // Release, then LB steps back to Play tab.
    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 4: true } })]);
    stepFrame(50);
    expect(onTab).toHaveBeenLastCalledWith('play');

    // Focus select and step options with A, RB, LB.
    const select = screen.getByLabelText('Map');
    select.focus();
    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 0: true } })]);
    stepFrame(50);
    expect(onSelect).toHaveBeenLastCalledWith('b');

    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 5: true } })]);
    stepFrame(50);
    expect(onSelect).toHaveBeenLastCalledWith('c');

    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 4: true } })]);
    stepFrame(50);
    expect(onSelect).toHaveBeenLastCalledWith('b');

    // Left stick Down moves to checkbox, skipping disabled and closed-details children.
    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { axes: [0, 0.85, 0, 0] })]);
    stepFrame(200);
    const checkbox = screen.getByLabelText('Toggle');
    expect(document.activeElement).toBe(checkbox);

    setPads([makePad(0, { buttons: { 0: true } })]);
    stepFrame(50);
    expect(checkbox.checked).toBe(true);

    // Next Down lands on <summary>More</summary>, then wraps to first tab (skips closed details child & disabled button).
    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 13: true } })]);
    stepFrame(200);
    expect(document.activeElement.tagName).toBe('SUMMARY');
    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 13: true } })]);
    stepFrame(200);
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Play' }));
  });

  it('traps focus inside an open drawer/dialog and closes it on B while restoring focus without firing onBack', () => {
    const onBack = vi.fn();
    const onStart = vi.fn();
    setPads([makePad(0)]);

    function Harness() {
      const rootRef = useRef(null);
      const triggerRef = useRef(null);
      const [open, setOpen] = useState(false);
      useCouchGamepads({ active: true, rootRef, onBack, onStart });
      return (
        <div ref={rootRef}>
          <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>Open Settings</button>
          <button type="button">Background Action</button>
          {open && (
            <aside className="arcade-drawer" aria-label="Settings">
              <div className="arcade-drawer-head">
                <h2>Settings</h2>
                <button type="button" onClick={() => { setOpen(false); triggerRef.current?.focus(); }}>Close</button>
              </div>
              <button type="button">Save Settings</button>
            </aside>
          )}
        </div>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Open Settings' });
    trigger.focus();

    // Press A to open drawer.
    setPads([makePad(0, { buttons: { 0: true } })]);
    stepFrame(50);
    expect(screen.getByRole('button', { name: 'Save Settings' })).toBeTruthy();

    // Release and press D-pad Down repeatedly: focus must stay strictly inside drawer.
    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 13: true } })]);
    stepFrame(200);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));

    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 13: true } })]);
    stepFrame(200);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save Settings' }));

    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 13: true } })]);
    stepFrame(200);
    // Wraps inside drawer back to Close, never escaping to Background Action.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));

    // Start behind an open drawer does not trigger onStart.
    setPads([makePad(0, { buttons: { 9: true } })]);
    stepFrame(50);
    expect(onStart).not.toHaveBeenCalled();

    // B closes the drawer cleanly and restores focus to trigger without calling onBack.
    setPads([makePad(0, { buttons: { 1: true } })]);
    stepFrame(50);
    expect(screen.queryByRole('button', { name: 'Save Settings' })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onBack).not.toHaveBeenCalled();
  });

  it('requires a second B press to confirm when confirmBack is enabled', () => {
    const onBack = vi.fn();
    setPads([makePad(0)]);

    function Harness() {
      const rootRef = useRef(null);
      const { confirmingBack } = useCouchGamepads({ active: true, rootRef, onBack, confirmBack: true });
      return (
        <div ref={rootRef}>
          <span data-testid="confirming">{String(confirmingBack)}</span>
          <button type="button">Play</button>
        </div>
      );
    }

    render(<Harness />);
    expect(screen.getByTestId('confirming').textContent).toBe('false');

    // First B arms confirmation without invoking destructive onBack.
    setPads([makePad(0, { buttons: { 1: true } })]);
    stepFrame(50);
    expect(onBack).not.toHaveBeenCalled();
    expect(screen.getByTestId('confirming').textContent).toBe('true');

    // Release and press B again within window confirms.
    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 1: true } })]);
    stepFrame(50);
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('confirming').textContent).toBe('false');
  });

  it('uses 2D spatial nearest-neighbor navigation when elements have layout rects', () => {
    setPads([makePad(0)]);

    function Harness() {
      const rootRef = useRef(null);
      useCouchGamepads({ active: true, rootRef });
      return (
        <div ref={rootRef}>
          <button type="button">TopLeft</button>
          <button type="button">TopRight</button>
          <button type="button">BottomLeft</button>
          <button type="button">BottomRight</button>
        </div>
      );
    }

    render(<Harness />);
    const rects = {
      TopLeft: { left: 0, top: 0, width: 100, height: 40, right: 100, bottom: 40 },
      TopRight: { left: 120, top: 0, width: 100, height: 40, right: 220, bottom: 40 },
      BottomLeft: { left: 0, top: 80, width: 100, height: 40, right: 100, bottom: 120 },
      BottomRight: { left: 120, top: 80, width: 100, height: 40, right: 220, bottom: 120 },
    };
    for (const [name, rect] of Object.entries(rects)) {
      vi.spyOn(screen.getByRole('button', { name }), 'getBoundingClientRect').mockReturnValue(rect);
    }

    screen.getByRole('button', { name: 'TopLeft' }).focus();
    // D-pad Down jumps directly to BottomLeft (skipping TopRight).
    setPads([makePad(0, { buttons: { 13: true } })]);
    stepFrame(200);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'BottomLeft' }));

    // D-pad Right jumps to BottomRight.
    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 15: true } })]);
    stepFrame(200);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'BottomRight' }));

    // D-pad Up jumps directly to TopRight.
    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 12: true } })]);
    stepFrame(200);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'TopRight' }));
  });

  it('sets data-couch-focus on gamepad focus navigation, clears on pointerdown, re-enables on next gamepad input, and cleans up on unmount with zero pads', () => {
    delete document.documentElement.dataset.couch;
    delete document.documentElement.dataset.couchFocus;

    function Harness() {
      const rootRef = useRef(null);
      const triggerRef = useRef(null);
      const [tab, setTab] = useState('play');
      const [drawerOpen, setDrawerOpen] = useState(false);
      useCouchGamepads({ active: true, rootRef });
      return (
        <div ref={rootRef}>
          <div role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'play'} onClick={() => setTab('play')}>Play</button>
            <button type="button" role="tab" aria-selected={tab === 'controls'} onClick={() => setTab('controls')}>Controls</button>
          </div>
          <button ref={triggerRef} type="button" onClick={() => setDrawerOpen(true)}>First</button>
          <button type="button">Second</button>
          {drawerOpen && (
            <aside className="arcade-drawer" aria-label="Settings">
              <div className="arcade-drawer-head">
                <button type="button" onClick={() => { setDrawerOpen(false); triggerRef.current?.focus(); }}>Close</button>
              </div>
            </aside>
          )}
        </div>
      );
    }

    const { unmount } = render(<Harness />);
    expect(document.documentElement.dataset.couchFocus).toBeUndefined();

    // Connecting a controller enables data-couch without showing sticky focus rings yet.
    setPads([makePad(0)]);
    act(() => {
      window.dispatchEvent(new Event('gamepadconnected'));
    });
    expect(document.documentElement.dataset.couch).toBe('true');
    expect(document.documentElement.dataset.couchFocus).toBeUndefined();

    // D-pad navigation sets data-couch-focus="true".
    setPads([makePad(0, { buttons: { 13: true } })]);
    stepFrame(200);
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Play' }));
    expect(document.documentElement.dataset.couchFocus).toBe('true');

    // Mouse/touch pointerdown clears data-couch-focus while keeping data-couch="true".
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Second' }));
    expect(document.documentElement.dataset.couchFocus).toBeUndefined();
    expect(document.documentElement.dataset.couch).toBe('true');

    // Next gamepad move re-enables data-couch-focus="true".
    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 13: true } })]);
    stepFrame(200);
    expect(document.documentElement.dataset.couchFocus).toBe('true');

    // Clear on pointerdown, then RB tab switch re-enables data-couch-focus.
    fireEvent.pointerDown(document.body);
    expect(document.documentElement.dataset.couchFocus).toBeUndefined();
    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 5: true } })]);
    stepFrame(50);
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Controls' }));
    expect(document.documentElement.dataset.couchFocus).toBe('true');

    // Clear on pointerdown, blur focus, then A focuses first control and sets data-couch-focus.
    fireEvent.pointerDown(document.body);
    document.activeElement?.blur?.();
    expect(document.documentElement.dataset.couchFocus).toBeUndefined();
    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 0: true } })]);
    stepFrame(50);
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Play' }));
    expect(document.documentElement.dataset.couchFocus).toBe('true');

    // Open drawer, clear on pointerdown, then B closes drawer and restores focus with data-couch-focus.
    const firstBtn = screen.getByRole('button', { name: 'First' });
    firstBtn.focus();
    fireEvent.click(firstBtn);
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(document.documentElement.dataset.couchFocus).toBeUndefined();
    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 1: true } })]);
    stepFrame(50);
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    expect(document.activeElement).toBe(firstBtn);
    expect(document.documentElement.dataset.couchFocus).toBe('true');

    // Unmounting with zero connected pads cleans up data-couch-focus as well as data-couch.
    setPads([]);
    act(() => {
      window.dispatchEvent(new Event('gamepaddisconnected'));
    });
    unmount();
    expect(document.documentElement.dataset.couch).toBeUndefined();
    expect(document.documentElement.dataset.couchFocus).toBeUndefined();
  });

  it('yields fallback hooks when a primary couch gamepad hook is active so inputs do not double-fire', () => {
    const clicked = vi.fn();
    setPads([makePad(0)]);

    function FallbackChild({ rootRef }) {
      useCouchGamepads({ active: true, fallback: true, rootRef });
      return null;
    }

    function Harness() {
      const rootRef = useRef(null);
      useCouchGamepads({ active: true, rootRef });
      return (
        <div ref={rootRef}>
          <button type="button" onClick={() => clicked('first')}>First</button>
          <button type="button" onClick={() => clicked('second')}>Second</button>
          <FallbackChild rootRef={rootRef} />
        </div>
      );
    }

    render(<Harness />);

    setPads([makePad(0, { buttons: { 13: true } })]);
    stepFrame(200);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First' }));

    setPads([makePad(0)]);
    stepFrame(50);
    setPads([makePad(0, { buttons: { 0: true } })]);
    stepFrame(50);
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(clicked).toHaveBeenCalledWith('first');
  });
});
