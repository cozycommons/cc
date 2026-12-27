import React from 'react';
import {render, screen, fireEvent, cleanup, act} from '@testing-library/react';
import {afterEach, it, expect, vi} from 'vitest';
import TouchControls from './TouchControls';

afterEach(() => {cleanup(); vi.useRealTimers();});

const ALL = Object.fromEntries(['left', 'soft', 'right', 'hold', 'hard', 'ccw', 'cw'].map(action => [action, {}]));

it('names all seven pad buttons and draws the glyphs at 32px', () => {
  render(<TouchControls targets={ALL} onInput={vi.fn()}/>);
  const names = ['Move left', 'Soft drop', 'Move right', 'Hold', 'Hard drop', 'Rotate left', 'Rotate right'];
  expect(screen.getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(names);
  for (const name of names.filter(name => name !== 'Hold')) {
    const glyph = screen.getByRole('button', {name}).querySelector('svg');
    expect(glyph).toHaveAttribute('width', '32');
    expect(glyph).toHaveAttribute('aria-hidden', 'true');
  }
  expect(screen.getByRole('button', {name: 'Hold'})).toHaveTextContent('HOLD');
});

it('draws hard drop differently from soft drop, on the action pad', () => {
  render(<TouchControls targets={ALL} onInput={vi.fn()}/>);
  const soft = screen.getByRole('button', {name: 'Soft drop'});
  const hard = screen.getByRole('button', {name: 'Hard drop'});
  expect(hard.querySelector('path').getAttribute('d')).not.toBe(soft.querySelector('path').getAttribute('d'));
  expect(soft.closest('.arcade-pad--movement')).not.toBeNull();
  expect(hard.closest('.arcade-pad--actions')).not.toBeNull();
});

it('shows only the actions the game exposes', () => {
  render(<TouchControls targets={{left: {}, hard: {}}} onInput={vi.fn()}/>);
  expect(screen.getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(['Move left', 'Hard drop']);
});


it('holds a quick pointer tap for one input pulse, even after implicit capture loss', () => {
  vi.useFakeTimers();
  const onInput = vi.fn();
  render(<TouchControls targets={ALL} onInput={onInput}/>);
  const hard = screen.getByRole('button', {name: 'Hard drop'});
  fireEvent.pointerDown(hard, {button: 0, pointerId: 1});
  fireEvent.pointerUp(hard, {pointerId: 1});
  fireEvent.lostPointerCapture(hard, {pointerId: 1});
  expect(onInput.mock.calls).toEqual([['hard', true]]);
  vi.advanceTimersByTime(50);
  expect(onInput.mock.calls).toEqual([['hard', true], ['hard', false]]);
});

it('releases a canceled pointer immediately', () => {
  vi.useFakeTimers();
  const onInput = vi.fn();
  render(<TouchControls targets={ALL} onInput={onInput}/>);
  const left = screen.getByRole('button', {name: 'Move left'});
  fireEvent.pointerDown(left, {button: 0, pointerId: 4});
  fireEvent.pointerCancel(left, {pointerId: 4});
  expect(onInput.mock.calls).toEqual([['left', true], ['left', false]]);
  vi.advanceTimersByTime(50);
  expect(onInput).toHaveBeenCalledTimes(2);
});

it('renders dual Amber-style sticks with drag aiming and tap-to-auto-aim for Boxhead', () => {
  vi.useFakeTimers();
  const bhTargets = Object.fromEntries(['up', 'down', 'left', 'right', 'fire', 'prev_weapon', 'next_weapon', 'pause'].map(k => [k, {}]));
  const onInput = vi.fn();
  const onAim = vi.fn();
  render(<TouchControls targets={bhTargets} onInput={onInput} onAim={onAim}/>);
  expect(screen.getByRole('group', {name: 'On-screen controls'})).toHaveAttribute('data-layout', 'boxhead');
  expect(screen.getAllByRole('button').map(b => b.getAttribute('aria-label'))).toEqual([
    'Move up', 'Move left', 'Move down', 'Move right', 'Prev weapon', 'Next weapon', 'Pause', 'Shoot / Use',
  ]);
  const moveStick = screen.getByLabelText('8-way movement stick');
  moveStick.getBoundingClientRect = () => ({left: 0, top: 0, width: 160, height: 160});
  // Dragging top-right engages both up and right simultaneously
  fireEvent.pointerDown(moveStick, {button: 0, pointerId: 9, clientX: 130, clientY: 30});
  expect(onInput.mock.calls).toEqual([['right', true], ['up', true]]);
  fireEvent.pointerUp(moveStick, {pointerId: 9});
  expect(onInput.mock.calls).toEqual([['right', true], ['up', true], ['right', false], ['up', false]]);

  // Right Amber aim stick: drag right aims & fires continuously, lifts on release
  const aimStick = screen.getByLabelText('Aim and shoot stick');
  aimStick.getBoundingClientRect = () => ({left: 200, top: 0, width: 160, height: 160});
  fireEvent.pointerDown(aimStick, {button: 0, pointerId: 10, clientX: 340, clientY: 80});
  expect(onAim).toHaveBeenLastCalledWith({dx: 1, dy: 0, firing: true, autoAim: false});
  fireEvent.pointerUp(aimStick, {pointerId: 10});
  expect(onAim).toHaveBeenLastCalledWith({dx: 0, dy: 0, firing: false, autoAim: false});

  // Quick tap inside deadzone: Brawl Stars auto-aim snap + fire pulse
  onAim.mockClear();
  fireEvent.pointerDown(aimStick, {button: 0, pointerId: 11, clientX: 280, clientY: 80});
  fireEvent.pointerUp(aimStick, {pointerId: 11});
  expect(onAim.mock.calls).toEqual([[{dx: 0, dy: 0, firing: true, autoAim: true}]]);
  act(() => { vi.advanceTimersByTime(100); });
  expect(onAim.mock.calls).toEqual([
    [{dx: 0, dy: 0, firing: true, autoAim: true}],
    [{dx: 0, dy: 0, firing: false, autoAim: false}],
  ]);
});

it('keeps touch buttons unfocusable and prevents mouse/touch focus theft', () => {
  render(<TouchControls targets={ALL} onInput={vi.fn()}/>);
  const left = screen.getByRole('button', {name: 'Move left'});
  expect(left).toHaveAttribute('tabindex', '-1');
  expect(fireEvent.mouseDown(left)).toBe(false);
  const group = screen.getByRole('group', {name: 'On-screen controls'});
  expect(fireEvent.mouseDown(group)).toBe(false);
  const touchStart = new Event('touchstart', {bubbles: true, cancelable: true});
  left.dispatchEvent(touchStart);
  expect(touchStart.defaultPrevented).toBe(true);
});

const shooterTargets = (...actions) => Object.fromEntries(
  ['left', 'right', 'jump', 'swap', 'pause', ...actions].map(action => [action, {}]),
);

it.each([
  ['Armor Mayhem', ['pickup', 'adrenaline', 'orders', 'scoreboard']],
  ['Strike Force Heroes 2', ['crouch', 'reload', 'killstreak']],
])('exposes only the native keyboard actions for %s and leaves shooting to the game', (_, actions) => {
  const targets = shooterTargets(...actions);
  render(<TouchControls targets={targets} onInput={vi.fn()}/>);
  expect(screen.getByRole('group', {name: 'On-screen controls'})).toHaveAttribute('data-layout', 'shooter');
  expect(screen.getAllByRole('button').map(button => button.dataset.action).sort()).toEqual(Object.keys(targets).sort());
  expect(screen.queryByLabelText('Aim and shoot stick')).toBeNull();
});

it('can jump and swap weapons without releasing a held direction', () => {
  vi.useFakeTimers();
  const onInput = vi.fn();
  render(<TouchControls targets={shooterTargets('reload', 'killstreak')} onInput={onInput}/>);
  const right = screen.getByLabelText('Move right');
  const jump = screen.getByLabelText('Jump');
  const swap = screen.getByLabelText('Swap weapon');
  fireEvent.pointerDown(right, {pointerId: 1, button: 0});
  fireEvent.pointerDown(jump, {pointerId: 2, button: 0});
  fireEvent.pointerCancel(jump, {pointerId: 2});
  fireEvent.pointerDown(swap, {pointerId: 3, button: 0});
  fireEvent.pointerUp(swap, {pointerId: 3});
  vi.advanceTimersByTime(60);
  expect(right).toHaveAttribute('data-held');
  fireEvent.lostPointerCapture(right, {pointerId: 1});
  expect(onInput.mock.calls).toEqual([
    ['right', true], ['jump', true], ['jump', false], ['swap', true], ['swap', false], ['right', false],
  ]);
});

it('keeps movement held when focus settles in the game frame or returns before the blur check', () => {
  vi.useFakeTimers();
  const onInput = vi.fn();
  render(<><iframe title="Game"/><TouchControls targets={shooterTargets()} onInput={onInput}/></>);
  const left = screen.getByLabelText('Move left');
  fireEvent.pointerDown(left, {pointerId: 1, button: 0});
  fireEvent(window, new Event('blur'));
  fireEvent(window, new Event('focus'));
  act(() => vi.advanceTimersByTime(0));
  expect(left).toHaveAttribute('data-held');
  fireEvent(window, new Event('blur'));
  screen.getByTitle('Game').focus();
  act(() => vi.advanceTimersByTime(0));
  expect(onInput.mock.calls).toEqual([['left', true]]);
});

it.each(['blur', 'pagehide', 'visibilitychange', 'unmount'])('releases held and pulsed shooter keys once on %s', reason => {
  vi.useFakeTimers();
  const onInput = vi.fn();
  const {unmount} = render(<TouchControls targets={shooterTargets('reload')} onInput={onInput}/>);
  const left = screen.getByLabelText('Move left');
  const reload = screen.getByLabelText('Reload');
  fireEvent.pointerDown(left, {pointerId: 1, button: 0});
  fireEvent.pointerDown(reload, {pointerId: 2, button: 0});
  fireEvent.pointerUp(reload, {pointerId: 2});
  if (reason === 'unmount') unmount();
  else if (reason === 'visibilitychange') {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    fireEvent(document, new Event(reason));
    hidden.mockRestore();
  } else fireEvent(window, new Event(reason));
  if (reason === 'blur') act(() => vi.advanceTimersByTime(0));
  expect(onInput.mock.calls).toEqual([['left', true], ['reload', true], ['left', false], ['reload', false]]);
  vi.runAllTimers();
  expect(onInput).toHaveBeenCalledTimes(4);
});
