import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {afterEach, it, expect, vi} from 'vitest';

// jsdom cannot create trusted key events, so events this test sends carry
// detail 1 and count as real keys; synthetic remapped keys do not.
const source = readFileSync(resolve(process.cwd(), '../backend/arcade/frame.js'), 'utf8')
  .replace('__PARENT_ORIGINS__', JSON.stringify(['http://localhost:8080']))
  .replace('if (!event.isTrusted) return;', 'if (!event.isTrusted && event.detail !== 1) return;');

const listeners = [];
afterEach(() => {
  for (const remove of listeners.splice(0)) remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function launchFrame(game, buttons = {0: 'left'}) {
  for (const target of [window, document]) {
    const add = target.addEventListener;
    vi.spyOn(target, 'addEventListener').mockImplementation((...args) => {
      listeners.push(() => target.removeEventListener(...args));
      add.apply(target, args);
    });
  }
  document.body.innerHTML = '<div id="game"></div><p id="status"></p>';
  const host = document.createElement('div');
  const inner = document.createElement('div');
  inner.tabIndex = 0;
  host.attachShadow({mode: 'open'}).append(inner);
  const loaded = vi.fn(async () => {});
  const touchActive = vi.fn();
  const pad = {index: 0, connected: true, buttons: [{pressed: false}], axes: []};
  let tick;
  vi.stubGlobal('navigator', {...navigator, getGamepads: () => [pad]});
  vi.stubGlobal('requestAnimationFrame', callback => {tick = callback; return 1;});
  vi.stubGlobal('RufflePlayer', {newest: () => ({createPlayer: () => Object.assign(host, {as3_touchActive: touchActive, ruffle: () => ({load: loaded})})})});
  new Function(source)();
  const launch = {game, entry: 'game.swf', session: 's', origins: {}, callbacks: {}, frame_rate: 60,
    input: {targets: {left: {code: 'ArrowLeft', key: 'ArrowLeft', key_code: 37}}, keys: {KeyJ: 'left'}, buttons}};
  window.dispatchEvent(new MessageEvent('message', {source: window, origin: 'http://localhost:8080',
    data: {type: 'arcade-launch', launch, settings: {sound: false}}}));
  await vi.waitFor(() => expect(loaded).toHaveBeenCalled());
  inner.focus();
  const seen = [];
  for (const type of ['keydown', 'keyup']) inner.addEventListener(type, event => seen.push([type, event.code, event.keyCode]));
  const key = (type, code, keyCode) => inner.dispatchEvent(new KeyboardEvent(type, {code, key: code, keyCode,
    detail: 1, bubbles: true, cancelable: true, composed: true}));

  const touch = (action, down, origin = 'http://localhost:8080', source = window) => {
    window.dispatchEvent(new MessageEvent('message', {origin, source, data: {type: 'arcade-touch', action, down}}));
  };
  return {key, seen, touch, touchActive, pad, tick};
}

it('holds Boxhead native and remapped taps for 48 ms and flushes pending releases on blur', async () => {
  const {key, seen} = await launchFrame('boxhead-2play');
  vi.useFakeTimers();
  const down = ['keydown', 'ArrowLeft', 37];
  const up = ['keyup', 'ArrowLeft', 37];
  key('keydown', 'ArrowLeft', 37);
  key('keyup', 'ArrowLeft', 37);
  vi.advanceTimersByTime(47);
  expect(seen).toEqual([down]);
  vi.advanceTimersByTime(1);
  expect(seen.splice(0)).toEqual([down, up]);

  key('keydown', 'KeyJ', 74);
  key('keyup', 'KeyJ', 74);
  vi.advanceTimersByTime(20);
  key('keydown', 'ArrowLeft', 37);
  vi.advanceTimersByTime(28);
  expect(seen).toEqual([down]);
  key('keyup', 'ArrowLeft', 37);
  expect(seen).toEqual([down]);
  window.dispatchEvent(new Event('blur'));
  expect(seen).toEqual([down, up]);
  vi.advanceTimersByTime(48);
  expect(seen).toEqual([down, up]);
});

it('keeps a held touch on blur but flushes a released touch and cancels its timer', async () => {
  const {touch, seen} = await launchFrame('boxhead-2play');
  vi.useFakeTimers();
  touch('left', true);
  window.dispatchEvent(new Event('blur'));
  expect(seen).toEqual([['keydown', 'ArrowLeft', 37]]);
  touch('left', false);
  expect(seen).toHaveLength(1);
  window.dispatchEvent(new Event('blur'));
  expect(seen).toEqual([['keydown', 'ArrowLeft', 37], ['keyup', 'ArrowLeft', 37]]);
  vi.advanceTimersByTime(48);
  expect(seen).toHaveLength(2);
});

it('ignores unmapped launch buttons and disconnect events without a gamepad', async () => {
  const {pad, tick, seen} = await launchFrame('sprint', {0: 'missing', 1: 'left'});
  pad.buttons[0].pressed = true;
  tick();
  expect(seen).toEqual([]);
  pad.buttons[1] = {pressed: true};
  tick();
  window.dispatchEvent(new Event('gamepaddisconnected'));
  expect(seen).toEqual([['keydown', 'ArrowLeft', 37]]);
  pad.buttons[1].pressed = false;
  tick();
  expect(seen).toEqual([['keydown', 'ArrowLeft', 37], ['keyup', 'ArrowLeft', 37]]);
});

it('delivers key releases immediately for native and remapped keys', async () => {
  const {key, seen, touch, touchActive, pad, tick} = await launchFrame('sprint');
  key('keydown', 'Space', 32); key('keyup', 'Space', 32);
  expect(seen).toEqual([['keydown', 'Space', 32], ['keyup', 'Space', 32]]);

  seen.length = 0;
  key('keydown', 'KeyJ', 74); key('keyup', 'KeyJ', 74);
  expect(seen).toEqual([['keydown', 'ArrowLeft', 37], ['keyup', 'ArrowLeft', 37]]);

  // Holding J while focus leaves: the game gets the release, and J works afterwards.
  seen.length = 0;
  key('keydown', 'KeyJ', 74);
  window.dispatchEvent(new Event('blur'));
  key('keydown', 'KeyJ', 74); key('keyup', 'KeyJ', 74);
  expect(seen).toEqual([['keydown', 'ArrowLeft', 37], ['keyup', 'ArrowLeft', 37],
    ['keydown', 'ArrowLeft', 37], ['keyup', 'ArrowLeft', 37]]);

  seen.length = 0;
  touch('left', true, 'https://wrong.example');
  touch('left', true, 'http://localhost:8080', null);
  touch('constructor', true);
  touch('left', true);
  touch('left', true); // One held touch, no artificial repeat.
  key('keydown', 'KeyJ', 74);
  touch('left', false); // The physical extra key still holds left.
  expect(seen).toEqual([['keydown', 'ArrowLeft', 37]]);
  key('keyup', 'KeyJ', 74);
  expect(seen).toEqual([['keydown', 'ArrowLeft', 37], ['keyup', 'ArrowLeft', 37]]);

  seen.length = 0;
  key('keydown', 'ArrowLeft', 37);
  touch('left', true);
  touch('left', false);
  expect(seen).toEqual([['keydown', 'ArrowLeft', 37]]);
  key('keyup', 'ArrowLeft', 37);
  expect(seen).toEqual([['keydown', 'ArrowLeft', 37], ['keyup', 'ArrowLeft', 37]]);

  seen.length = 0;
  key('keydown', 'KeyJ', 74);
  window.dispatchEvent(new Event('blur'));
  touch('left', true);
  key('keyup', 'KeyJ', 74); // The key released after blur does not cancel the finger.
  expect(seen).toEqual([['keydown', 'ArrowLeft', 37], ['keyup', 'ArrowLeft', 37],
    ['keydown', 'ArrowLeft', 37]]);
  touch('left', false);
  expect(seen.at(-1)).toEqual(['keyup', 'ArrowLeft', 37]);

  seen.length = 0;
  pad.buttons[0].pressed = true;
  tick();
  window.dispatchEvent(new Event('blur'));
  touch('left', true);
  pad.buttons[0].pressed = false;
  tick();
  expect(seen).toEqual([['keydown', 'ArrowLeft', 37], ['keyup', 'ArrowLeft', 37],
    ['keydown', 'ArrowLeft', 37]]);
  touch('left', false);
  expect(seen.at(-1)).toEqual(['keyup', 'ArrowLeft', 37]);

  // A window blur while holding an on-screen touch button must not release the touch
  // or break subsequent touches, and touch down notifies as3_touchActive(true).
  seen.length = 0;
  touch('left', true);
  window.dispatchEvent(new Event('blur'));
  expect(seen).toEqual([['keydown', 'ArrowLeft', 37]]);
  expect(touchActive).toHaveBeenCalledWith(true);
  touch('left', false);
  expect(seen).toEqual([['keydown', 'ArrowLeft', 37], ['keyup', 'ArrowLeft', 37]]);
});
