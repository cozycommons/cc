import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACTIONS, bindKey, canBind, cleanControls, createControls, createGameControls, keyFor, loadControls, saveControls, withControls,
} from '../../../backend/arcade/bo1_web/controls.mjs';
import Bo1Controls from './Bo1Controls.jsx';

const PAGE = 'https://api.example.test/arcade/bo1/web/?room=zm-1#fridge_token=t';
const sentBy = (address) => new URL(address).searchParams.get('controls') || '';

function memory() {
  const kept = new Map();
  return { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) };
}

function fakeGame(view = '65') {
  let line = '';
  let answer = '';
  const game = {
    view,
    commands: [],
    binds: [],
    state: 10,
    menus: 0,
    _rex_bo1_client_state: () => game.state,
    _rex_bo1_in_menus: () => game.menus,
    _rex_bo1_cmd_char(code) {
      if (code) { line += String.fromCharCode(code); return; }
      game.commands.push(line);
      game.view = line.split(' ')[2];
      line = '';
    },
    _rex_bo1_dvar_query() { answer = line === 'cg_fov' ? game.view : ''; line = ''; return answer.length; },
    _rex_bo1_dvar_char: (i) => answer.charCodeAt(i),
    _rex_input_reset_keybinds() { game.binds = []; },
    _rex_input_set_keybind(id, code) { game.binds.push([id, code]); },
    _rex_input_set_ads_toggle: vi.fn(),
    _rex_input_set_ads_sensitivity_scale: vi.fn(),
    _rex_input_on_raw_mouse_move: vi.fn(),
  };
  return game;
}

afterEach(() => { cleanup(); localStorage.clear(); });

describe('Black Ops keys', () => {
  it('swaps two actions instead of leaving one without a key', () => {
    const keys = bindKey({}, 'KeyF', 'KeyC');
    expect([keyFor(keys, 'KeyF'), keyFor(keys, 'KeyC')]).toEqual(['KeyC', 'KeyF']);
    expect(bindKey(keys, 'KeyF', 'KeyF')).toEqual({});
  });

  it('never leaves two actions on one key, whatever order they are changed in', () => {
    const codes = [...ACTIONS.map(({ id }) => id), 'KeyE', 'KeyX', 'Numpad0'];
    let keys = {};
    for (let i = 0; i < 400; i += 1) {
      keys = bindKey(keys, ACTIONS[(i * 7) % ACTIONS.length].id, codes[(i * 13 + (i >> 3)) % codes.length]);
      expect(new Set(ACTIONS.map(({ id }) => keyFor(keys, id))).size).toBe(ACTIONS.length);
    }
  });

  it('refuses keys that work the menus or the browser', () => {
    for (const code of ['ArrowUp', 'Enter', 'Escape', 'ControlLeft', 'AltRight', 'MetaLeft', 'F5', 'F9', '', undefined]) expect(canBind(code)).toBe(false);
    expect(bindKey({}, 'KeyC', 'ControlLeft')).toBeNull();
    expect(cleanControls({ keys: { KeyC: 'KeyF' } }).keys).toEqual({});
  });
});

describe('Black Ops settings from the lobby', () => {
  it('leaves the address alone until something is changed', () => {
    const storage = memory();
    expect(withControls(PAGE, storage)).toBe(PAGE);
    saveControls({ view: 90, keys: { KeyF: 'KeyE' } }, storage);
    const address = withControls(PAGE, storage);
    expect(new URL(address).hash).toBe('#fridge_token=t');
    expect(JSON.parse(sentBy(address))).toEqual({ view: 90, aim: 100, invert: false, adsToggle: false, keys: { KeyF: 'KeyE' } });
  });

  it('keeps what was changed in the game until the lobby changes that setting', () => {
    const lobby = memory();
    const storage = memory();
    const open = () => createControls({ sent: sentBy(withControls(PAGE, lobby)), storage });
    saveControls({ view: 90 }, lobby);
    open().set({ view: 80, aim: 70 });
    saveControls({ view: 90, invert: true }, lobby);
    expect(open().get()).toMatchObject({ view: 80, aim: 70, invert: true });
    saveControls({ view: 65, invert: true }, lobby);
    expect(open().get()).toMatchObject({ view: 65, aim: 70, invert: true });
  });

  it('takes over the old aiming switch and ignores a broken address', () => {
    expect(createControls({ sent: '{"view":', before: { adsToggle: true }, storage: memory() }).get()).toEqual(cleanControls({ adsToggle: true }));
  });
});

describe('Black Ops settings in the game', () => {
  const start = (controls, game = fakeGame()) => {
    const now = { ...cleanControls(controls) };
    return { game, now, controls: createGameControls({ game, get: () => now, text: (value) => value }) };
  };

  it('sends nothing to the game for a player who changed nothing', () => {
    const { game, controls } = start({});
    controls.apply();
    controls.keepView();
    expect([game.commands, game.binds]).toEqual([[], []]);
  });

  it('leaves the view alone in the menus and while a map loads', () => {
    const { game, controls } = start({ view: 90 });
    game.state = 7;
    controls.keepView();
    Object.assign(game, { state: 10, menus: 1 });
    controls.keepView();
    expect(game.commands).toEqual([]);
    game.menus = 0;
    controls.keepView();
    expect(game.view).toBe('90');
  });

  it('puts the view back after a spawn but leaves the camera shots of the game alone', () => {
    const { game, now, controls } = start({ view: 90 });
    controls.apply();
    controls.keepView();
    expect(game.commands).toEqual(['set cg_fov 90']);
    game.view = '40';
    controls.keepView();
    expect(game.view).toBe('40');
    game.view = '65';
    controls.keepView();
    expect(game.view).toBe('90');
    controls.keepView();
    now.view = 65;
    controls.keepView();
    controls.keepView();
    expect([game.view, game.commands.length]).toEqual(['65', 3]);
  });

  it('follows a view slider that is still moving', () => {
    const { game, now, controls } = start({});
    for (const view of [70, 75, 80, 90, 70, 65]) {
      now.view = view;
      controls.apply();
      expect(game.view).toBe(String(view));
    }
  });

  it('turns the mouse, aiming and keys the way the player asked', () => {
    const { game, now, controls } = start({ invert: true, aim: 70, adsToggle: true, keys: { KeyF: 'KeyE' } });
    controls.apply();
    controls.apply();
    expect(game._rex_input_set_ads_toggle).toHaveBeenLastCalledWith(1);
    expect(game._rex_input_set_ads_sensitivity_scale).toHaveBeenLastCalledWith(0.7);
    expect(game.binds).toEqual([['KeyF', 'KeyE']]);
    now.keys = {};
    controls.apply();
    expect(game.binds).toEqual([]);
  });

  it('turns only up and down around', () => {
    const game = fakeGame();
    const real = game._rex_input_on_raw_mouse_move;
    const { now } = start({ invert: true }, game);
    game._rex_input_on_raw_mouse_move(10, 4);
    now.invert = false;
    game._rex_input_on_raw_mouse_move(10, 4);
    expect(real.mock.calls).toEqual([[10, -4], [10, 4]]);
  });
});

describe('Black Ops controls in the lobby', () => {
  const show = () => render(<Bo1Controls mouse={{ mouse: { sensitivity: 1, dpi: null }, change: vi.fn(), keep: async () => {} }} />);

  it('stops waiting for a key when the player goes somewhere else', () => {
    show();
    const jump = screen.getByRole('button', { name: /^Jump/ });
    fireEvent.click(jump);
    expect(jump.textContent).toBe('Press a key');
    fireEvent.blur(jump);
    fireEvent.keyDown(window, { code: 'KeyJ', key: 'j' });
    expect(jump.textContent).toBe('Space');
  });

  it('changes a key, refuses one it cannot use, and resets', () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Use, buy, revive: F' }));
    fireEvent.keyDown(window, { code: 'ControlLeft', key: 'Control' });
    expect(screen.getByText(/Control cannot be used/)).toBeTruthy();
    fireEvent.keyDown(window, { code: 'KeyE', key: 'e' });
    expect(screen.getByRole('button', { name: 'Use, buy, revive: E' })).toBeTruthy();
    expect(loadControls().keys).toEqual({ KeyF: 'KeyE' });
    fireEvent.click(screen.getByRole('button', { name: 'Reset keys' }));
    expect(loadControls().keys).toEqual({});
  });

  it('stops asking on Esc and saves the other settings', () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Reload: R' }));
    fireEvent.keyDown(window, { code: 'Escape', key: 'Escape' });
    fireEvent.keyDown(window, { code: 'KeyX', key: 'x' });
    fireEvent.change(screen.getByLabelText('Field of view'), { target: { value: '90' } });
    fireEvent.click(screen.getByLabelText('Invert mouse look'));
    expect(loadControls()).toEqual({ view: 90, aim: 100, invert: true, adsToggle: false, keys: {} });
  });
});
