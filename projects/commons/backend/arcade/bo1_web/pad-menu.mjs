// Lets a controller use the buttons of a panel over the game: the stick or D-pad moves, and A presses.
const PRESS = 0;
const BACK = [12, 14];
const FORTH = [13, 15];
const TILT = 0.6;
// Players are still pressing buttons when a game ends.
const SETTLE_MS = 1200;

const down = (pad, buttons) => buttons.some((button) => pad.buttons[button]?.pressed);
const tilted = (pad) => [pad.axes[0] || 0, pad.axes[1] || 0].find((tilt) => Math.abs(tilt) > TILT) || 0;

function wanted(pad) {
  if (down(pad, [PRESS])) return 'press';
  if (down(pad, BACK) || tilted(pad) < 0) return 'back';
  if (down(pad, FORTH) || tilted(pad) > 0) return 'forth';
  return '';
}

// The game reads the controller all the time, so an open panel would share every press with the menu behind it. The game gets
// controllers at rest until the panel is gone and the last button is up. Returns the way to read the real ones.
export function keepPadsFromGame(panel, nav = navigator) {
  const original = nav.getGamepads.bind(nav);
  const read = () => [...original()];
  let quiet = false;
  const resting = (pad) => pad && {
    id: pad.id,
    index: pad.index,
    connected: pad.connected,
    mapping: pad.mapping,
    timestamp: pad.timestamp,
    vibrationActuator: pad.vibrationActuator,
    axes: pad.axes.map(() => 0),
    buttons: pad.buttons.map(() => ({ pressed: false, touched: false, value: 0 })),
  };
  nav.getGamepads = () => {
    const pads = read();
    quiet = Boolean(panel()) || (quiet && pads.some((pad) => pad?.buttons.some((button) => button.pressed)));
    return quiet ? pads.map(resting) : pads;
  };
  return read;
}

export function createPadMenu({ panel, pads = () => navigator.getGamepads?.() ?? [], now = () => performance.now() }) {
  let shown = null;
  let since = 0;
  let held = true;
  return function check() {
    const open = panel();
    if (open !== shown) {
      shown = open;
      since = now();
      held = true;
    }
    if (!open) return;
    const want = [...pads()].filter((pad) => pad?.connected).map(wanted).find(Boolean);
    if (!want) {
      held = false;
      return;
    }
    if (held || now() - since < SETTLE_MS) {
      held = true;
      return;
    }
    held = true;
    const buttons = [...open.querySelectorAll('button')].filter((button) => !button.disabled && !button.closest('[hidden]'));
    if (!buttons.length) return;
    // While a panel only waits, its one button leaves the game. That takes a move first, so a stray press cannot do it.
    const main = buttons.find((button) => button.matches('.cozy-after-play, .primary'));
    const at = buttons.indexOf(document.activeElement);
    if (want === 'press') (at < 0 ? main : buttons[at])?.click();
    else if (at < 0) (main || buttons[0]).focus();
    else buttons[(at + (want === 'back' ? buttons.length - 1 : 1)) % buttons.length].focus();
  };
}
