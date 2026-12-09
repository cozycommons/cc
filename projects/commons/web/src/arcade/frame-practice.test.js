import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {expect, it, vi} from 'vitest';

const source = readFileSync(resolve(process.cwd(), '../backend/arcade/frame.js'), 'utf8')
  .replace('__PARENT_ORIGINS__', JSON.stringify(['http://localhost:8080']));

it('loads the package’s Practice bridge even when a newer Ruffle is already present', async () => {
  document.body.innerHTML = '<div id="game"></div><p id="status"></p>';
  const player = document.createElement('div');
  const load = vi.fn(async () => {});
  player.ruffle = () => ({load});
  const extension = {createPlayer: vi.fn()};
  const local = {createPlayer: vi.fn(() => player)};
  const sources = {extension};
  window.RufflePlayer = {sources, newest: () => extension};
  const append = vi.spyOn(document.head, 'append').mockImplementation(script => {
    expect(script.src).toMatch(/\/player\/ruffle-practice-v1\.js$/);
    sources.local = local;
    script.onload();
  });
  try {
    new Function(source)();
    window.dispatchEvent(new MessageEvent('message', {
      source: window, origin: 'http://localhost:8080',
      data: {type: 'arcade-launch', launch: {
        entry: 'sprint.swf', game: 'practice', trusted: true, session: 's',
        origins: {}, callbacks: {}, input: {targets: {}, keys: {}, buttons: {}},
      }, settings: {sound: false}},
    }));
    await vi.waitFor(() => expect(load).toHaveBeenCalled());
    expect(append).toHaveBeenCalledOnce();
    expect(extension.createPlayer).not.toHaveBeenCalled();
    expect(local.createPlayer).toHaveBeenCalledOnce();
    expect(window.arcadePracticeCall('blocksCoachEnabled')).toBe(true);
  } finally {
    append.mockRestore();
    delete window.RufflePlayer;
    delete window.arcadePracticeCall;
  }
});
