import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {it, expect, vi} from 'vitest';

// jsdom cannot create trusted key events, so events this test sends carry
// detail 1 and count as real keys; the frame's own replayed keyups (detail 0) do not.
const source = readFileSync(resolve(process.cwd(), '../backend/arcade/frame.js'), 'utf8')
  .replace('__PARENT_ORIGINS__', JSON.stringify(['http://localhost:8080']))
  .replace('if (!event.isTrusted) return;', 'if (!event.isTrusted && event.detail !== 1) return;');

const sleep = ms => new Promise(done => setTimeout(done, ms));

it('holds a short tap until a 20 ms game tick and a frame have passed', async () => {
  document.body.innerHTML = '<div id="game"></div><p id="status"></p>';
  const host = document.createElement('div');
  const inner = document.createElement('div');
  inner.tabIndex = 0;
  host.attachShadow({mode: 'open'}).append(inner);
  const loaded = vi.fn(async () => {});
  window.RufflePlayer = {newest: () => ({createPlayer: () => Object.assign(host, {ruffle: () => ({load: loaded})})})};
  new Function(source)();
  // 60 fps: keys stay down at least 38.7 ms (20 ms tick + 16.7 ms frame + 2 ms).
  const launch = {entry: 'game.swf', session: 's', origins: {}, callbacks: {}, frame_rate: 60,
    input: {targets: {left: {code: 'ArrowLeft', key: 'ArrowLeft', key_code: 37}}, keys: {KeyJ: 'left'}, buttons: {}}};
  window.dispatchEvent(new MessageEvent('message', {source: window, origin: 'http://localhost:8080',
    data: {type: 'arcade-launch', launch, settings: {sound: false}}}));
  await vi.waitFor(() => expect(loaded).toHaveBeenCalled());
  inner.focus();
  const seen = [];
  for (const type of ['keydown', 'keyup']) inner.addEventListener(type, event => seen.push([type, event.code, event.keyCode]));
  const key = (type, code, keyCode) => inner.dispatchEvent(new KeyboardEvent(type, {code, key: code, keyCode,
    detail: 1, bubbles: true, cancelable: true, composed: true}));

  // The game's own key: a 0 ms tap reaches the game as a down, then an up 38.7 ms later.
  key('keydown', 'Space', 32); key('keyup', 'Space', 32);
  expect(seen).toEqual([['keydown', 'Space', 32]]);
  await vi.waitFor(() => expect(seen).toEqual([['keydown', 'Space', 32], ['keyup', 'Space', 32]]));

  // A second tap during the held-back up sends that up first, so both taps count.
  seen.length = 0;
  key('keydown', 'Space', 32); key('keyup', 'Space', 32); key('keydown', 'Space', 32);
  expect(seen).toEqual([['keydown', 'Space', 32], ['keyup', 'Space', 32], ['keydown', 'Space', 32]]);
  await sleep(60); key('keyup', 'Space', 32);
  expect(seen.at(-1)).toEqual(['keyup', 'Space', 32]); // held longer than a frame: no delay

  // A bound key is held the same way before its game key goes up.
  seen.length = 0;
  key('keydown', 'KeyJ', 74); key('keyup', 'KeyJ', 74);
  expect(seen).toEqual([['keydown', 'ArrowLeft', 37]]);
  await vi.waitFor(() => expect(seen).toEqual([['keydown', 'ArrowLeft', 37], ['keyup', 'ArrowLeft', 37]]));
});
