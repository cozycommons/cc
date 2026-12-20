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
