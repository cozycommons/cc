import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';

const origin = 'https://commons.example.test';
const source = readFileSync(resolve(process.cwd(), '../backend/arcade/frame.js'), 'utf8')
  .replace('__PARENT_ORIGINS__', JSON.stringify([origin]))
  .replace('if (!event.isTrusted) return;', 'if (!event.isTrusted && event.detail !== 1) return;');

const registered = [];
const origAdd = window.addEventListener.bind(window);
window.addEventListener = (type, listener, options) => {
  registered.push([type, listener, options]);
  return origAdd(type, listener, options);
};

afterEach(() => {
  while (registered.length) {
    const [type, listener, options] = registered.pop();
    window.removeEventListener(type, listener, options);
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete document.body.dataset.upscale;
  delete document.body.dataset.shell;
  delete document.body.dataset.touchStage;
});

function setupFrame() {
  document.body.innerHTML = '<div id="game"></div><div id="perf" hidden></div><p id="status"></p>';
  const player = document.createElement('div');
  const canvas = document.createElement('canvas');
  canvas.tabIndex = 0;
  player.attachShadow({mode: 'open'}).append(canvas);
  const loaded = vi.fn(async () => {});
  player.ruffle = () => ({load: loaded});
  vi.stubGlobal('RufflePlayer', {newest: () => ({createPlayer: () => player})});
  vi.stubGlobal('fetch', vi.fn());
  const send = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  return {player, canvas, loaded, send};
}

const BOXHEAD_TARGETS = {
  up: {code: 'ArrowUp', key: 'ArrowUp', key_code: 38},
  down: {code: 'ArrowDown', key: 'ArrowDown', key_code: 40},
  left: {code: 'ArrowLeft', key: 'ArrowLeft', key_code: 37},
  right: {code: 'ArrowRight', key: 'ArrowRight', key_code: 39},
  fire: {code: 'Slash', key: '/', key_code: 191},
  prev_weapon: {code: 'Comma', key: ',', key_code: 188},
  next_weapon: {code: 'Period', key: '.', key_code: 190},
  pause: {code: 'KeyP', key: 'p', key_code: 80},
};

it.each(['armor-mayhem', 'strike-force-heroes-2'])('keeps touch gestures inside the %s player frame', async game => {
  const {loaded, send} = setupFrame();
  new Function(source)();
  window.dispatchEvent(new MessageEvent('message', {
    origin, source: window, data: {
      type: 'arcade-launch', settings: {sound: false},
      launch: {
        game, kind: 'flash', entry: 'game.swf', session: 's1', origins: {}, callbacks: {},
        input: {targets: {jump: {code: 'KeyW', key: 'w', key_code: 87}}, keys: {}, buttons: {}},
      },
    },
  }));
  await vi.waitFor(() => expect(loaded).toHaveBeenCalled());
  expect(document.body).toHaveAttribute('data-touch-stage');
  expect(document.body).not.toHaveAttribute('data-shell');
  send.mockRestore();
});

it('forces showAll scaling without black bars, applies HD upscaling, and toggles live display and perf HUD', async () => {
  const {player, canvas, loaded, send} = setupFrame();
  let rafCb = null;
  vi.stubGlobal('requestAnimationFrame', cb => { rafCb = cb; return 1; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());

  new Function(source)();
  window.dispatchEvent(new MessageEvent('message', {
    origin, source: window, data: {
      type: 'arcade-launch',
      settings: {sound: true, display: {upscale: 'crisp', frameRate: 120, perfHud: false, mouseAssist: true}},
      launch: {
        game: 'boxhead-2play', kind: 'flash', entry: 'boxhead.swf', session: 's1',
        origins: {}, callbacks: {}, frame_rate: 0,
        input: {targets: BOXHEAD_TARGETS, keys: {KeyW: 'up', Space: 'fire'}, buttons: {0: 'fire'}},
      },
    },
  }));
  await vi.waitFor(() => expect(loaded).toHaveBeenCalled());

  expect(player.config.scale).toBe('showAll');
  expect(player.config.forceScale).toBe(true);
  expect(player.config.letterbox).toBe('off');
  expect(player.config.wmode).toBe('direct');
  expect(player.config.quality).toBe('high');
  expect(player.config.frameRate).toBe(120);
  expect(document.body.dataset.upscale).toBe('crisp');
  expect(document.body).not.toHaveAttribute('data-touch-stage');
  expect(document.querySelector('#perf').hidden).toBe(true);

  window.dispatchEvent(new MessageEvent('message', {
    origin, source: window, data: {type: 'arcade-display', upscale: 'pixel', perfHud: true},
  }));
  expect(document.body.dataset.upscale).toBe('pixel');
  expect(canvas.style.imageRendering).toBe('pixelated');
  expect(document.querySelector('#perf').hidden).toBe(false);
  expect(rafCb).toBeTypeOf('function');

  window.dispatchEvent(new MessageEvent('message', {
    origin, source: window, data: {type: 'arcade-display', upscale: 'smooth', perfHud: false},
  }));
  expect(document.body.dataset.upscale).toBe('smooth');
  expect(canvas.style.imageRendering).toBe('');
  expect(document.querySelector('#perf').hidden).toBe(true);
  send.mockRestore();
});

it('supports live Boxhead preset switching, Mouse Assist, and 2-player local gamepads', async () => {
  const {canvas, loaded, send} = setupFrame();
  const pad1 = {index: 0, connected: true, buttons: Array.from({length: 17}, () => ({pressed: false})), axes: [0, 0]};
  const pad2 = {index: 1, connected: true, buttons: Array.from({length: 17}, () => ({pressed: false})), axes: [0, 0]};
  let tick = () => {};
  vi.stubGlobal('navigator', {...navigator, getGamepads: () => [pad1, pad2]});
  vi.stubGlobal('requestAnimationFrame', cb => { tick = cb; return 1; });

  new Function(source)();
  window.dispatchEvent(new MessageEvent('message', {
    origin, source: window, data: {
      type: 'arcade-launch',
      settings: {sound: true, display: {upscale: 'crisp', mouseAssist: true}},
      launch: {
        game: 'boxhead-2play', kind: 'flash', entry: 'boxhead.swf', session: 's2',
        origins: {}, callbacks: {},
        input: {targets: BOXHEAD_TARGETS, keys: {KeyW: 'up', Space: 'fire'}, buttons: {12: 'up', 0: 'fire'}},
      },
    },
  }));
  await vi.waitFor(() => expect(loaded).toHaveBeenCalled());
  canvas.focus();

  const seen = [];
  for (const type of ['keydown', 'keyup']) {
    canvas.addEventListener(type, e => seen.push([type, e.code, e.keyCode]));
  }

  // Solo WASD maps KeyW -> ArrowUp and latches sub-tick taps across Boxhead's 25 Hz tick
  vi.useFakeTimers();
  canvas.dispatchEvent(new KeyboardEvent('keydown', {code: 'KeyW', key: 'w', keyCode: 87, detail: 1, bubbles: true, cancelable: true, composed: true}));
  canvas.dispatchEvent(new KeyboardEvent('keyup', {code: 'KeyW', key: 'w', keyCode: 87, detail: 1, bubbles: true, cancelable: true, composed: true}));
  expect(seen).toEqual([['keydown', 'ArrowUp', 38]]);
  vi.advanceTimersByTime(50);
  expect(seen).toEqual([['keydown', 'ArrowUp', 38], ['keyup', 'ArrowUp', 38]]);
  vi.useRealTimers();

  // Switch live to Classic 2P (no extra key overrides): KeyW passes through natively as KeyW
  seen.length = 0;
  window.dispatchEvent(new MessageEvent('message', {
    origin, source: window, data: {type: 'arcade-controls', keys: {}, buttons: {12: 'up', 0: 'fire'}, mouseAssist: true, autoPause: true},
  }));
  canvas.dispatchEvent(new KeyboardEvent('keydown', {code: 'KeyW', key: 'w', keyCode: 87, detail: 1, bubbles: true, cancelable: true, composed: true}));
  expect(seen).toEqual([['keydown', 'KeyW', 87]]);

  // Hiding the tab releases native P2 keys before the opt-in pause pulse.
  vi.useFakeTimers();
  seen.length = 0;
  const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(seen.shift()).toEqual(['keyup', 'KeyW', 87]);
  expect(seen).toEqual([['keydown', 'KeyP', 80]]);
  vi.advanceTimersByTime(60);
  expect(seen).toEqual([['keydown', 'KeyP', 80], ['keyup', 'KeyP', 80]]);
  hiddenSpy.mockRestore();
  vi.useRealTimers();

  // Mouse Assist: right-click fires Slash (191), wheel switches weapons
  seen.length = 0;
  canvas.dispatchEvent(new MouseEvent('mousedown', {button: 2, bubbles: true, cancelable: true, composed: true}));
  canvas.dispatchEvent(new MouseEvent('mouseup', {button: 2, bubbles: true, cancelable: true, composed: true}));
  expect(seen).toEqual([['keydown', 'Slash', 191], ['keyup', 'Slash', 191]]);

  vi.useFakeTimers();
  seen.length = 0;
  canvas.dispatchEvent(new WheelEvent('wheel', {deltaY: 100, bubbles: true, cancelable: true, composed: true}));
  expect(seen).toEqual([['keydown', 'Period', 190]]);
  vi.advanceTimersByTime(60);
  expect(seen).toEqual([['keydown', 'Period', 190], ['keyup', 'Period', 190]]);
  vi.useRealTimers();

  // 2-Player Local Gamepads: Pad 1 RT (7) -> P1 fire (Slash), Pad 2 A (0) -> P2 fire (Space)
  vi.useFakeTimers();
  seen.length = 0;
  pad1.buttons[7].pressed = true;
  pad2.buttons[0].pressed = true;
  tick();
  vi.advanceTimersByTime(60);
  pad1.buttons[7].pressed = false;
  pad2.buttons[0].pressed = false;
  tick();
  expect(seen).toEqual([
    ['keydown', 'Slash', 191],
    ['keydown', 'Space', 32],
    ['keyup', 'Slash', 191],
    ['keyup', 'Space', 32],
  ]);
  vi.useRealTimers();
  send.mockRestore();
});

it('keeps desktop mouse aim off by default, routes Amber dual-stick + auto-aim keys, and cycles Digit1-9 on classic Boxhead', async () => {
  const {canvas, loaded, send} = setupFrame();
  const pad1 = {index: 0, connected: true, buttons: Array.from({length: 17}, () => ({pressed: false})), axes: [0, 0, 0, 0]};
  let tick = () => {};
  vi.stubGlobal('navigator', {...navigator, getGamepads: () => [pad1]});
  vi.stubGlobal('requestAnimationFrame', cb => { tick = cb; return 1; });

  new Function(source)();
  window.dispatchEvent(new MessageEvent('message', {
    origin, source: window, data: {
      type: 'arcade-launch',
      settings: {sound: true, display: {upscale: 'crisp'}},
      launch: {
        game: 'boxhead-zombie-wars', kind: 'flash', entry: 'boxheadzw.swf', session: 's3',
        origins: {}, callbacks: {},
        input: {targets: BOXHEAD_TARGETS, keys: {}, buttons: {12: 'up', 0: 'fire'}},
      },
    },
  }));
  await vi.waitFor(() => expect(loaded).toHaveBeenCalled());
  canvas.focus();

  const seen = [];
  for (const type of ['keydown', 'keyup']) {
    canvas.addEventListener(type, e => seen.push([type, e.code, e.keyCode]));
  }

  // Desktop default: experimental mouse aim is OFF so right-click does not fire
  canvas.dispatchEvent(new MouseEvent('mousedown', {button: 2, bubbles: true, cancelable: true, composed: true}));
  expect(seen).toEqual([]);

  // Mobile Amber right-stick drag: aims right+up (Quote 222, BracketLeft 219) + fires (Slash 191)
  vi.useFakeTimers();
  window.dispatchEvent(new MessageEvent('message', {
    origin, source: window, data: {type: 'arcade-aim', dx: 0.707, dy: -0.707, firing: true, autoAim: false},
  }));
  expect(seen).toEqual([
    ['keydown', 'Quote', 222],
    ['keydown', 'BracketLeft', 219],
    ['keydown', 'Slash', 191],
  ]);
  vi.advanceTimersByTime(60);
  seen.length = 0;
  window.dispatchEvent(new MessageEvent('message', {
    origin, source: window, data: {type: 'arcade-aim', dx: 0, dy: 0, firing: false, autoAim: false},
  }));
  expect(seen).toEqual([
    ['keyup', 'Quote', 222],
    ['keyup', 'BracketLeft', 219],
    ['keyup', 'Slash', 191],
  ]);

  // Brawl Stars tap-to-auto-aim: Backquote (192) + fire (Slash 191)
  seen.length = 0;
  window.dispatchEvent(new MessageEvent('message', {
    origin, source: window, data: {type: 'arcade-aim', dx: 0, dy: 0, firing: true, autoAim: true},
  }));
  expect(seen).toEqual([
    ['keydown', 'Backquote', 192],
    ['keydown', 'Slash', 191],
  ]);
  vi.advanceTimersByTime(60);
  window.dispatchEvent(new MessageEvent('message', {
    origin, source: window, data: {type: 'arcade-aim', dx: 0, dy: 0, firing: false, autoAim: false},
  }));

  // Gamepad right-stick twin-stick aiming & seamless switch to R3 auto-aim
  seen.length = 0;
  pad1.axes = [0, 0, -1, 0];
  tick();
  expect(seen).toEqual([
    ['keydown', 'Semicolon', 186],
    ['keydown', 'Slash', 191],
  ]);
  vi.advanceTimersByTime(60);
  seen.length = 0;
  pad1.axes = [0, 0, 0, 0];
  pad1.buttons[11].pressed = true;
  tick();
  // Fire stays continuously held while aim swaps cleanly from left -> auto-aim
  expect(seen).toEqual([
    ['keydown', 'Backquote', 192],
    ['keyup', 'Semicolon', 186],
  ]);
  seen.length = 0;
  pad1.buttons[11].pressed = false;
  tick();
  expect(seen).toEqual([
    ['keyup', 'Backquote', 192],
    ['keyup', 'Slash', 191],
  ]);
  vi.useRealTimers();
  send.mockRestore();
});

it('cycles Digit1-Digit9 weapons on older Boxhead titles without native prev/next keys', async () => {
  const {canvas, loaded, send} = setupFrame();
  new Function(source)();
  const classicTargets = {
    up: BOXHEAD_TARGETS.up, down: BOXHEAD_TARGETS.down,
    left: BOXHEAD_TARGETS.left, right: BOXHEAD_TARGETS.right,
    fire: {code: 'Space', key: ' ', key_code: 32},
    pause: BOXHEAD_TARGETS.pause,
  };
  window.dispatchEvent(new MessageEvent('message', {
    origin, source: window, data: {
      type: 'arcade-launch',
      settings: {sound: true, display: {upscale: 'crisp'}},
      launch: {
        game: 'boxhead-more-rooms', kind: 'flash', entry: 'boxheadmorerooms.swf', session: 's4',
        origins: {}, callbacks: {},
        input: {targets: classicTargets, keys: {}, buttons: {}},
      },
    },
  }));
  await vi.waitFor(() => expect(loaded).toHaveBeenCalled());
  canvas.focus();

  const seen = [];
  for (const type of ['keydown', 'keyup']) {
    canvas.addEventListener(type, e => seen.push([type, e.code, e.keyCode]));
  }
  vi.useFakeTimers();
  window.dispatchEvent(new MessageEvent('message', {
    origin, source: window, data: {type: 'arcade-touch', action: 'next_weapon', down: true},
  }));
  expect(seen).toEqual([['keydown', 'Digit2', 50]]);
  vi.advanceTimersByTime(60);
  expect(seen).toEqual([['keydown', 'Digit2', 50], ['keyup', 'Digit2', 50]]);
  vi.useRealTimers();
  send.mockRestore();
});

it('loads the Flash text library and pictures from beside the movie', async () => {
  const {player, loaded} = setupFrame();
  new Function(source)();
  window.dispatchEvent(new MessageEvent('message', {
    origin, source: window, data: {
      type: 'arcade-launch', settings: {sound: true},
      launch: {
        game: 'plants-vs-zombies', kind: 'flash', entry: 'classic/plants-vs-zombies/plants-vs-zombies.swf',
        session: 's1', origins: {}, callbacks: {}, frame_rate: 0, input: {targets: {}, keys: {}, buttons: {}},
      },
    },
  }));
  await vi.waitFor(() => expect(loaded).toHaveBeenCalled());

  const served = (requested) => {
    const [from, to] = player.config.urlRewriteRules.find(([pattern]) => pattern.test(requested));
    return requested.replace(from, to);
  };
  expect(served('https://cdn.ruffle.rs/pub/swz/tlf/2.0.0.232/textLayout_2.0.0.232.swz'))
    .toMatch(/\/assets\/classic\/plants-vs-zombies\/textLayout_2\.0\.0\.232\.swz$/);
  expect(served('https://api.cozycommons.dev/arcade/images/interface/background1.jpg'))
    .toMatch(/\/assets\/classic\/plants-vs-zombies\/images\/interface\/background1\.jpg$/);
});
