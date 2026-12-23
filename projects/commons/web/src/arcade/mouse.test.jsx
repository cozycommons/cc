import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import MouseSetting from './MouseSetting.jsx';
import { MOUSE_GAMES, MOUSE_KEY, loadMouse, saveMouse, withMouse } from './mouse.js';

const URL_IN = 'https://play.example.test/arcade/w/wl.tok/?play=1&map=mp_dome#profile=wp.tok';
const before = [...MOUSE_GAMES];

beforeEach(() => {
  localStorage.clear();
  MOUSE_GAMES.clear();
  MOUSE_GAMES.add('mw2');
});
afterEach(() => {
  MOUSE_GAMES.clear();
  before.forEach((game) => MOUSE_GAMES.add(game));
});

const sensitivity = () => screen.getByLabelText('Counter-Strike sensitivity');
const type = (input, value) => fireEvent.change(input, { target: { value } });

it('passes a saved sensitivity to a game that reads it and keeps the rest of the address', () => {
  expect(withMouse(URL_IN, 'mw2')).toBe(URL_IN);
  saveMouse({ sensitivity: 0.4, dpi: 1600 });
  const url = new URL(withMouse(URL_IN, 'mw2'));
  expect(Object.fromEntries(url.searchParams)).toEqual({ play: '1', map: 'mp_dome', cs_sens: '0.4' });
  expect(url.hash).toBe('#profile=wp.tok');
});

it('leaves a game that cannot read it alone', () => {
  saveMouse({ sensitivity: 0.4, dpi: null });
  expect(withMouse(URL_IN, 'halo-ce')).toBe(URL_IN);
  const { container } = render(<MouseSetting game="halo-ce" />);
  expect(container).toBeEmptyDOMElement();
});

it('saves what the player types and shows the length of a full turn', () => {
  render(<MouseSetting game="mw2" />);
  type(sensitivity(), '0,4');
  type(screen.getByLabelText('Mouse DPI (optional)'), '1600');
  expect(loadMouse()).toEqual({ sensitivity: 0.4, dpi: 1600 });
  expect(screen.getByText(/A full turn takes 64\.9 cm/)).toBeInTheDocument();
});

it('keeps the last good value while the text is wrong, and forgets it when cleared', () => {
  saveMouse({ sensitivity: 0.4, dpi: null });
  render(<MouseSetting game="mw2" />);
  type(sensitivity(), '40');
  expect(screen.getByText('Enter a sensitivity from 0.05 to 10.')).toBeInTheDocument();
  expect(sensitivity()).toHaveAttribute('aria-invalid', 'true');
  expect(loadMouse().sensitivity).toBe(0.4);
  type(sensitivity(), '');
  expect(loadMouse().sensitivity).toBeNull();
  expect(withMouse(URL_IN, 'mw2')).toBe(URL_IN);
});

it.each(['nope', '{"sensitivity":"fast"}', '{"sensitivity":99}', 'null'])('ignores a damaged saved setting: %s', (saved) => {
  localStorage.setItem(MOUSE_KEY, saved);
  expect(withMouse(URL_IN, 'mw2')).toBe(URL_IN);
});
