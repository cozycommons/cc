import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPadMenu } from '../../../backend/arcade/bo1_web/pad-menu.mjs';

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
});
