import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPadMenu, keepPadsFromGame } from '../../../backend/arcade/bo1_web/pad-menu.mjs';

const pad = (pressed = [], axes = [0, 0]) => ({
  connected: true, axes, buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: pressed.includes(i) })),
});

function openMenu(html) {
  document.body.innerHTML = html;
  let time = 0;
  let held = [null, pad()];
  const check = createPadMenu({ panel: () => document.querySelector('section:not([hidden])'), pads: () => held, now: () => time });
  const pressed = vi.fn();
  document.body.addEventListener('click', (event) => pressed(event.target.textContent));
  return {
    pressed,
    check,
    wait: (ms) => { time += ms; check(); },
    tap: (state) => { held = [null, state]; check(); held = [null, pad()]; check(); },
    hold: (state) => { held = [null, state]; check(); },
  };
}

describe('A controller on the panels over the game', () => {
  afterEach(() => { document.body.replaceChildren(); });
  const RESULTS = '<section><button class="cozy-after-play">Play again</button><button>Change map</button><button hidden>Leave</button></section>';

  it('presses Play again with A, and moves to the other buttons with the stick or D-pad', () => {
    const menu = openMenu(RESULTS);
    menu.wait(0);
    menu.wait(1500);
    menu.tap(pad([0]));
    expect(menu.pressed.mock.calls).toEqual([['Play again']]);
    menu.tap(pad([15]));
    menu.tap(pad([], [0.9, 0]));
    expect(document.activeElement.textContent).toBe('Change map');
    menu.tap(pad([13]));
    expect(document.activeElement.textContent).toBe('Play again');
    menu.tap(pad([14]));
    menu.tap(pad([0]));
    expect(menu.pressed).toHaveBeenLastCalledWith('Change map');
  });

  it('ignores what the player was still pressing when the game ended', () => {
    const menu = openMenu(RESULTS);
    menu.hold(pad([0]));
    menu.wait(3000);
    expect(menu.pressed).not.toHaveBeenCalled();
    menu.tap(pad());
    menu.tap(pad([0]));
    expect(menu.pressed).toHaveBeenCalledTimes(1);

    const quick = openMenu(RESULTS);
    quick.wait(0);
    quick.wait(300);
    quick.tap(pad([0]));
    expect(quick.pressed).not.toHaveBeenCalled();
  });

  it('presses once per push, and does nothing while no panel is open', () => {
    const menu = openMenu(RESULTS.replace('<section>', '<section hidden>'));
    menu.wait(2000);
    menu.tap(pad([0]));
    expect(menu.pressed).not.toHaveBeenCalled();
    document.querySelector('section').hidden = false;
    menu.wait(0);
    menu.wait(1500);
    menu.hold(pad([0]));
    menu.wait(500);
    menu.wait(500);
    expect(menu.pressed).toHaveBeenCalledTimes(1);
  });

  it('does not leave the game on a stray A while the panel only waits', () => {
    const menu = openMenu('<section tabindex="-1"><button class="cozy-after-play" hidden>Play again</button><button>Back to the lobby</button></section>');
    document.querySelector('section').focus();
    menu.wait(0);
    menu.wait(1500);
    menu.tap(pad([0]));
    menu.tap(pad([0]));
    expect(menu.pressed).not.toHaveBeenCalled();
    menu.tap(pad([13]));
    menu.tap(pad([0]));
    expect(menu.pressed.mock.calls).toEqual([['Back to the lobby']]);
  });

  it('gives the game a controller at rest while a panel is open, and until the last button is up', () => {
    let open = null;
    let real = [null, { ...pad([0], [0.8, 0]), id: 'Pad', index: 1, mapping: 'standard' }];
    const nav = { getGamepads() { return this === nav ? real : []; } };
    const read = keepPadsFromGame(() => open, nav);
    const seen = () => nav.getGamepads()[1];
    expect(seen().buttons[0].pressed).toBe(true);
    open = {};
    expect(seen()).toMatchObject({ connected: true, id: 'Pad', index: 1, axes: [0, 0] });
    expect(seen().buttons).toHaveLength(17);
    expect(seen().buttons[0].pressed).toBe(false);
    expect(read()[1].buttons[0].pressed).toBe(true);
    open = null;
    expect(seen().buttons[0].pressed).toBe(false);
    real = [null, pad()];
    seen();
    real = [null, pad([0])];
    expect(seen().buttons[0].pressed).toBe(true);
    expect(nav.getGamepads()[0]).toBe(null);
  });
});
