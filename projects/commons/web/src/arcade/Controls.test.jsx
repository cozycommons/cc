import React, {useState} from 'react';
import {render, screen, fireEvent, cleanup, act, within} from '@testing-library/react';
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

it('distinguishes game defaults from extra keys, shows controller status, and confirms before clearing custom bindings', () => {
  const pad = {index: 0, connected: true, buttons: Array.from({length: 17}, () => ({pressed: false})), axes: [0, 0]};
  vi.stubGlobal('navigator', {...navigator, getGamepads: () => [pad]});
  render(<Harness initial={{keys: {left: 'KeyJ'}, pad: {right: 15}}}/>);

  const legend = within(screen.getByLabelText('Keyboard and gamepad legend'));
  expect(legend.getByText('Game default')).toBeVisible();
  expect(legend.getByText('Extra key')).toBeVisible();
  expect(legend.getByText('Controller connected')).toBeVisible();
  expect(document.querySelector('[data-code="ArrowLeft"]')).toHaveAttribute('data-bound', 'game');
  expect(document.querySelector('[data-code="KeyJ"]')).toHaveAttribute('data-bound', 'extra');
  expect(screen.queryByLabelText('Gamepad summary')).toBeNull();

  // First click opens inline confirmation; data-agent-confirm sits only on the confirm button
  fireEvent.click(screen.getByRole('button', {name: 'Clear extra keys and buttons'}));
  expect(latest).toEqual({keys: {left: 'KeyJ'}, pad: {right: 15}});
  const confirmBtn = screen.getByRole('button', {name: 'Clear bindings'});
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
  expect(screen.queryByRole('button', {name: 'Clear bindings'})).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Clear extra keys and buttons'}));

  // #12: Stale confirmingClear does not self-reopen after choosing Game defaults and rebinding
  fireEvent.click(screen.getByRole('button', {name: 'Clear extra keys and buttons'}));
  fireEvent.click(screen.getByRole('button', {name: 'Game defaults'}));
  expect(screen.queryByRole('button', {name: 'Clear bindings'})).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: 'WASD'}));
  expect(screen.queryByRole('button', {name: 'Clear bindings'})).toBeNull();

  // Confirming clears all extra bindings
  fireEvent.click(screen.getByRole('button', {name: 'Clear extra keys and buttons'}));
  fireEvent.click(screen.getByRole('button', {name: 'Clear bindings'}));
  expect(latest).toEqual({keys: {}, pad: {}});
  expect(screen.queryByRole('button', {name: 'Clear extra keys and buttons'})).toBeNull();
});
