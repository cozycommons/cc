import React, {useState} from 'react';
import {render, screen, fireEvent, cleanup, act} from '@testing-library/react';
import {afterEach, it, expect, vi} from 'vitest';
import Controls, {keyLabel, buttonLabel} from './Controls';

const actions = [{id: 'left', name: 'Move left', game_key: 'ArrowLeft'}, {id: 'right', name: 'Move right', game_key: 'ArrowRight'},
  {id: 'cw', name: 'Rotate right', game_key: 'KeyX'}];
let latest;
function Harness({initial}) {
  const [binding, setBinding] = useState(initial);
  latest = binding;
  return <Controls actions={actions} binding={binding} onChange={setBinding}/>;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('labels keys and standard gamepad buttons', () => {
  expect(keyLabel('ArrowLeft')).toBe('←');
  expect(keyLabel('KeyJ')).toBe('J');
  expect(keyLabel('ShiftLeft')).toBe('Shift');
  expect(buttonLabel(14)).toBe('D-pad ←');
  expect(buttonLabel(undefined)).toBe('—');
});

it('invites the player to set an empty binding', () => {
  render(<Harness initial={{keys: {left: 'KeyJ'}, pad: {}}}/>);
  expect(screen.getByRole('button', {name: 'Extra key for Move left'})).toHaveTextContent('J');
  expect(screen.getByRole('button', {name: 'Extra key for Rotate right'})).toHaveTextContent('Set');
  expect(screen.getByRole('button', {name: 'Gamepad button for Move left'})).toHaveTextContent('Set');
});

it('shows conflicts without moving a binding and lets the player choose a free key', () => {
  render(<Harness initial={{keys: {left: 'KeyJ', right: 'KeyL'}, pad: {}}}/>);
  fireEvent.click(screen.getByRole('button', {name: 'Extra key for Move right'}));
  expect(screen.getByRole('button', {name: 'Extra key for Move right'})).toHaveTextContent('Press a key…');
  fireEvent.keyDown(window, {code: 'KeyJ'});
  expect(latest.keys).toEqual({left: 'KeyJ', right: 'KeyL'});
  expect(screen.getByRole('status')).toHaveTextContent('J is bound to Move left.');
  fireEvent.click(screen.getByRole('button', {name: 'Extra key for Move right'}));
  fireEvent.click(screen.getByRole('button', {name: 'D'}));
  expect(latest.keys).toEqual({left: 'KeyJ', right: 'KeyD'});
});

it('refuses a key the game already uses and clears with Escape', () => {
  render(<Harness initial={{keys: {left: 'KeyJ'}, pad: {}}}/>);
  fireEvent.click(screen.getByRole('button', {name: 'Extra key for Move left'}));
  fireEvent.keyDown(window, {code: 'KeyX'});
  expect(screen.getByRole('status')).toHaveTextContent("X is already the game's key for Rotate right.");
  expect(latest.keys).toEqual({left: 'KeyJ'});
  fireEvent.click(screen.getByRole('button', {name: 'Extra key for Move left'}));
  fireEvent.keyDown(window, {code: 'Escape'});
  expect(latest.keys).toEqual({});
});

it('binds the first gamepad button pressed after listening starts', async () => {
  const buttons = Array.from({length: 17}, () => ({pressed: false}));
  buttons[0].pressed = true; // held before listening: ignored
  const pad = {index: 0, connected: true, buttons, axes: [0, 0]};
  vi.stubGlobal('navigator', {...navigator, getGamepads: () => [pad]});
  let tick;
  vi.stubGlobal('requestAnimationFrame', callback => { tick = callback; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  render(<Harness initial={{keys: {}, pad: {left: 14, right: 15}}}/>);
  fireEvent.click(screen.getByRole('button', {name: 'Gamepad button for Move left'}));
  act(() => tick());
  expect(latest.pad.left).toBe(14);
  buttons[15].pressed = true;
  act(() => tick());
  expect(latest.pad).toEqual({left: 15});
  expect(screen.getByRole('button', {name: 'Gamepad button for Move left'})).toHaveTextContent('D-pad →');
});

it('cancels gamepad rebind when holding B or Back for 800 ms, while still allowing short tap bind', () => {
  let nowMs = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
  const buttons = Array.from({length: 17}, () => ({pressed: false, value: 0}));
  const pad = {index: 0, connected: true, buttons, axes: [0, 0]};
  vi.stubGlobal('navigator', {...navigator, getGamepads: () => [pad]});
  let tick = null;
  vi.stubGlobal('requestAnimationFrame', callback => { tick = callback; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => {});

  render(<Harness initial={{keys: {}, pad: {left: 14}}}/>);
  const padBtn = screen.getByRole('button', {name: 'Gamepad button for Move left'});

  // Hold B (button 1) for 800 ms -> cancels without changing existing binding.
  fireEvent.click(padBtn);
  expect(padBtn).toHaveTextContent('Press a button…');
  buttons[1].pressed = true;
  buttons[1].value = 1;
  act(() => tick());
  nowMs += 400;
  act(() => tick());
  expect(padBtn).toHaveTextContent('Press a button…');
  nowMs += 450;
  act(() => tick());
  expect(padBtn).toHaveTextContent('D-pad ←');
  expect(latest.pad).toEqual({left: 14});

  // Release B, start listening again, hold Back (button 8) for 800 ms -> cancels too.
  buttons[1].pressed = false;
  buttons[1].value = 0;
  fireEvent.click(padBtn);
  expect(padBtn).toHaveTextContent('Press a button…');
  buttons[8].pressed = true;
  buttons[8].value = 1;
  act(() => tick());
  nowMs += 850;
  act(() => tick());
  expect(padBtn).toHaveTextContent('D-pad ←');
  expect(latest.pad).toEqual({left: 14});

  // Release Back, start listening again, tap B briefly (< 800 ms) -> binds B.
  buttons[8].pressed = false;
  buttons[8].value = 0;
  fireEvent.click(padBtn);
  buttons[1].pressed = true;
  buttons[1].value = 1;
  act(() => tick());
  nowMs += 150;
  buttons[1].pressed = false;
  buttons[1].value = 0;
  act(() => tick());
  expect(latest.pad).toEqual({left: 1});
  expect(padBtn).toHaveTextContent('B');
});

it('cancels gamepad rebind automatically after 6 seconds of inactivity', () => {
  vi.useFakeTimers();
  try {
    vi.stubGlobal('navigator', {...navigator, getGamepads: () => []});
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});

    render(<Harness initial={{keys: {}, pad: {left: 14}}}/>);
    const padBtn = screen.getByRole('button', {name: 'Gamepad button for Move left'});
    fireEvent.click(padBtn);
    expect(padBtn).toHaveTextContent('Press a button…');

    act(() => {
      vi.advanceTimersByTime(5900);
    });
    expect(padBtn).toHaveTextContent('Press a button…');

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(padBtn).toHaveTextContent('D-pad ←');
    expect(latest.pad).toEqual({left: 14});
  } finally {
    vi.useRealTimers();
  }
});

it('offers Boxhead solo WASD and classic 2P presets when editing Boxhead controls', () => {
  const bhActions = [
    {id: 'up', name: 'Move up', game_key: 'ArrowUp'},
    {id: 'down', name: 'Move down', game_key: 'ArrowDown'},
    {id: 'left', name: 'Move left', game_key: 'ArrowLeft'},
    {id: 'right', name: 'Move right', game_key: 'ArrowRight'},
    {id: 'fire', name: 'Shoot / Use', game_key: 'Slash'},
    {id: 'prev_weapon', name: 'Prev weapon', game_key: 'Comma'},
    {id: 'next_weapon', name: 'Next weapon', game_key: 'Period'},
  ];
  function BoxheadHarness() {
    const [binding, setBinding] = useState({keys: {}, pad: {}});
    latest = binding;
    return <Controls game="boxhead-2play" actions={bhActions} binding={binding} onChange={setBinding}/>;
  }
  render(<BoxheadHarness />);
  fireEvent.click(screen.getByRole('button', {name: 'Solo · WASD + Space'}));
  expect(latest.keys).toEqual({
    up: 'KeyW', down: 'KeyS', left: 'KeyA', right: 'KeyD',
    fire: 'Space', prev_weapon: 'KeyQ', next_weapon: 'KeyE',
  });
  fireEvent.click(screen.getByRole('button', {name: 'Classic 2P (Arrows)'}));
  expect(latest.keys).toEqual({});
});

it('distinguishes game defaults from extra keys and confirms before clearing custom bindings', () => {
  render(<Harness initial={{keys: {left: 'KeyJ'}, pad: {right: 15}}}/>);

  expect(document.querySelector('[data-code="ArrowLeft"]')).toHaveAttribute('data-bound', 'game');
  expect(document.querySelector('[data-code="KeyJ"]')).toHaveAttribute('data-bound', 'extra');

  // First click opens inline confirmation; data-agent-confirm sits only on the confirm button
  fireEvent.click(screen.getByRole('button', {name: 'Clear my keys'}));
  expect(latest).toEqual({keys: {left: 'KeyJ'}, pad: {right: 15}});
  const confirmBtn = screen.getByRole('button', {name: 'Clear all'});
  const cancelBtn = screen.getByRole('button', {name: 'Cancel'});
  expect(confirmBtn.getAttribute('data-agent-confirm')).toBeTruthy();
  expect(cancelBtn.closest('[data-agent-confirm]')).toBeNull();
  expect(document.activeElement).toBe(cancelBtn);

  // #12: Escape dismisses only the confirmation bar without bubbling to a parent drawer
  const drawerEsc = vi.fn();
  window.addEventListener('keydown', drawerEsc);
  try {
    fireEvent.keyDown(window, {key: 'Escape'});
  } finally {
    window.removeEventListener('keydown', drawerEsc);
  }
  expect(drawerEsc).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', {name: 'Clear all'})).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Clear my keys'}));

  // #12: Stale confirmingClear does not self-reopen after choosing Game defaults and rebinding
  fireEvent.click(screen.getByRole('button', {name: 'Clear my keys'}));
  fireEvent.click(screen.getByRole('button', {name: 'Game defaults'}));
  expect(screen.queryByRole('button', {name: 'Clear all'})).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: 'WASD'}));
  expect(screen.queryByRole('button', {name: 'Clear all'})).toBeNull();

  // Confirming clears all extra bindings
  fireEvent.click(screen.getByRole('button', {name: 'Clear my keys'}));
  fireEvent.click(screen.getByRole('button', {name: 'Clear all'}));
  expect(latest).toEqual({keys: {}, pad: {}});
  expect(screen.queryByRole('button', {name: 'Clear my keys'})).toBeNull();
});
