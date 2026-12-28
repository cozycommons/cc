import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {it, expect, vi} from 'vitest';

const source = readFileSync(resolve(process.cwd(), '../backend/arcade/frame.js'), 'utf8')
  .replace('__PARENT_ORIGINS__', JSON.stringify(['http://localhost:8080']));

it('reports each saved shell round once without disabling the pad or replacing the player', async () => {
  document.body.innerHTML = '<div id="game"></div><p id="status"></p>';
  const player = document.createElement('div');
  player.tabIndex = 0;
  const load = vi.fn(async () => {});
  player.ruffle = () => ({load});
  window.RufflePlayer = {sources: {local: {createPlayer: () => player}}};
  const append = vi.spyOn(document.head, 'append').mockImplementation(script => {
    expect(script.src).toMatch(/\/player\/ruffle\.js$/);
    script.onload();
  });
  const send = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  const message = data => window.dispatchEvent(new MessageEvent('message', {
    origin: 'http://localhost:8080', source: window, data,
  }));
  const root = '/arcade/v/package';
  const apiUrl = new URL(root + '/compat/api', location.href).href;
  let run = 'first';
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, url: apiUrl, headers: new Headers({'X-Arcade-Run': 'finished', 'X-Arcade-Run-Id': run}),
  })));
  try {
    new Function(source)();
    message({type: 'arcade-launch', settings: {sound: false}, launch: {
      trusted: true, game: 'blocks-shell', shell_mode: 'marathon', root, frame_rate: 240, entry: 'shell.swf',
      origins: {}, callbacks: {}, session: 's', input: {
        targets: {left: {code: 'ArrowLeft', key: 'ArrowLeft', key_code: 37}}, keys: {KeyJ: 'left'}, buttons: {},
      },
    }});
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({type: 'arcade-input-ready'}, 'http://localhost:8080'));
    expect(load.mock.calls[0][0].parameters.startMode).toBe('marathon');
    expect(player.config).not.toHaveProperty('frameRate');
    expect(document.body).toHaveAttribute('data-shell');
    expect(document.body).toHaveAttribute('data-touch-stage');
    await window.fetch(apiUrl);
    await window.fetch(apiUrl);
    run = 'second';
    await window.fetch(apiUrl);
    expect(send.mock.calls.filter(([data]) => data.type === 'arcade-result').map(([data]) => data.run))
      .toEqual(['first', 'second']);
    const button = vi.fn();
    player.addEventListener('keydown', button);
    message({type: 'arcade-touch', action: 'left', down: true});
    expect(button.mock.calls[0][0].code).toBe('ArrowLeft');
    message({type: 'arcade-touch', action: 'left', down: false});
    expect(document.querySelector('#game > *')).toBe(player);
    // A hidden tab takes focus from the player, so the shell's own keys-lost hook pauses.
    const blur = vi.spyOn(player, 'blur');
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(blur).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false);
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));  // shown again: nothing to release
    expect(blur).toHaveBeenCalledTimes(1);
    expect(button.mock.calls.filter(([event]) => event.code === 'Escape' || event.code === 'KeyP')).toEqual([]);
  } finally {
    append.mockRestore();
    send.mockRestore();
    vi.unstubAllGlobals();
    delete window.RufflePlayer;
  }
});


it('omits startMode when launching the unified Rstris Hub (empty shell_mode)', async () => {
  document.body.innerHTML = '<div id="game"></div><p id="status"></p>';
  const player = document.createElement('div');
  player.tabIndex = 0;
  const load = vi.fn(async () => {});
  player.ruffle = () => ({load});
  window.RufflePlayer = {sources: {local: {createPlayer: () => player}}};
  const append = vi.spyOn(document.head, 'append').mockImplementation(script => {
    script.onload();
  });
  const send = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  try {
    new Function(source)();
    window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8080', source: window, data: {
      type: 'arcade-launch', settings: {sound: false}, launch: {
        trusted: true, game: 'blocks-shell', shell_mode: '', root: '/arcade/v/package', frame_rate: 0, entry: 'shell.swf',
        origins: {}, callbacks: {}, session: 's', input: {targets: {}, keys: {}, buttons: {}},
      },
    }}));
    await vi.waitFor(() => expect(load).toHaveBeenCalled());
    expect(load.mock.calls[0][0].parameters).not.toHaveProperty('startMode');
    expect(load.mock.calls[0][0].parameters).not.toHaveProperty('touch');
    expect(Number(load.mock.calls[0][0].parameters.displayFps)).toBeGreaterThanOrEqual(60);
    expect(player.config.wmode).toBe('direct');
    expect(player.config.logLevel).toBe('error');
  } finally {
    append.mockRestore();
    send.mockRestore();
  }
});

it('passes touch=1 and activates touch mode for Rstris shell on coarse-pointer touch devices', async () => {
  document.body.innerHTML = '<div id="game"></div><p id="status"></p>';
  const player = document.createElement('div');
  player.tabIndex = 0;
  const load = vi.fn(async () => {});
  const touchActive = vi.fn();
  player.ruffle = () => ({load});
  player.as3_touchActive = touchActive;
  window.RufflePlayer = {sources: {local: {createPlayer: () => player}}};
  const append = vi.spyOn(document.head, 'append').mockImplementation(script => { script.onload(); });
  const send = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  vi.stubGlobal('matchMedia', query => ({matches: query === '(pointer: coarse)'}));
  try {
    new Function(source)();
    window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8080', source: window, data: {
      type: 'arcade-launch', settings: {sound: false}, launch: {
        trusted: true, game: 'blocks-shell', shell_mode: '', root: '/arcade/v/package', frame_rate: 0, entry: 'shell.swf',
        origins: {}, callbacks: {}, session: 's', input: {targets: {}, keys: {}, buttons: {}},
      },
    }}));
    await vi.waitFor(() => expect(load).toHaveBeenCalled());
    expect(load.mock.calls[0][0].parameters.touch).toBe('1');
    expect(touchActive).toHaveBeenCalledWith(true);
  } finally {
    append.mockRestore();
    send.mockRestore();
    vi.unstubAllGlobals();
    delete window.RufflePlayer;
  }
});


it('forwards arcade-shell-go bezel navigation to player.as3_shellGo without reloading', async () => {
  document.body.innerHTML = '<div id="game"></div><p id="status"></p>';
  const player = document.createElement('div');
  player.tabIndex = 0;
  const load = vi.fn(async () => {});
  const shellGo = vi.fn(() => true);
  player.ruffle = () => ({load});
  player.as3_shellGo = shellGo;
  window.RufflePlayer = {sources: {local: {createPlayer: () => player}}};
  const append = vi.spyOn(document.head, 'append').mockImplementation(script => { script.onload(); });
  const send = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  try {
    new Function(source)();
    window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8080', source: window, data: {
      type: 'arcade-launch', settings: {sound: false}, launch: {
        trusted: true, game: 'blocks-shell', shell_mode: '', root: '/arcade/v/package', frame_rate: 0, entry: 'shell.swf',
        origins: {}, callbacks: {}, session: 's', input: {targets: {}, keys: {}, buttons: {}},
      },
    }}));
    await vi.waitFor(() => expect(load).toHaveBeenCalled());
    window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8080', source: window, data: {
      type: 'arcade-shell-go', target: 'battle',
    }}));
    expect(shellGo).toHaveBeenCalledWith('battle');
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    append.mockRestore();
    send.mockRestore();
  }
});

it('tells the page which mode the shell entered, through the no-eval player only when the launch offers it', async () => {
  const launchShell = async bridge => {
    document.body.innerHTML = '<div id="game"></div><p id="status"></p>';
    const player = document.createElement('div');
    const load = vi.fn(async () => {});
    player.ruffle = () => ({load});
    window.RufflePlayer = {sources: {local: {createPlayer: () => player}}};
    const scripts = [];
    const append = vi.spyOn(document.head, 'append').mockImplementation(script => { scripts.push(script.src); script.onload(); });
    const send = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
    new Function(source)();
    window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8080', source: window, data: {
      type: 'arcade-launch', settings: {sound: false}, launch: {
        trusted: true, game: 'blocks-shell', shell_mode: '', root: '/arcade/v/package', frame_rate: 0, entry: 'shell.swf',
        origins: {}, callbacks: {}, session: 's', input: {targets: {}, keys: {}, buttons: {}}, ...(bridge ? {bridge} : {}),
      },
    }}));
    await vi.waitFor(() => expect(load).toHaveBeenCalled());
    append.mockRestore();
    return {scripts, send};
  };
  try {
    const stock = await launchShell(undefined);
    expect(stock.scripts).toEqual([expect.stringMatching(/\/player\/ruffle\.js$/)]);
    expect(window.arcadePracticeCall).toBeUndefined();
    stock.send.mockRestore();

    const {scripts, send} = await launchShell(true);
    expect(scripts).toEqual([expect.stringMatching(/\/player\/ruffle-practice-v1\.js$/)]);
    const modes = () => send.mock.calls.filter(([data]) => data.type === 'arcade-shell-mode').map(([data]) => data.mode);
    window.arcadePracticeCall('blocksShellMode', ['battle']);
    window.arcadePracticeCall('blocksShellMode', ['shell-practice']);
    window.arcadePracticeCall('blocksShellMode', ['rstris']);
    window.arcadePracticeCall('blocksShellMode', ['marathon']);
    window.arcadePracticeCall('blocksShellMode', ['ultra']);
    window.arcadePracticeCall('blocksShellMode', ['options']);
    window.arcadePracticeCall('blocksShellMode', [{mode: 'battle'}]);
    expect(window.arcadePracticeCall('blocksCoachEnabled', [null])).toBeUndefined();
    expect(modes()).toEqual(['battle', 'practice', 'hub', 'marathon', 'hub']);
    send.mockRestore();
  } finally {
    delete window.arcadePracticeCall;
    delete window.RufflePlayer;
  }
});

it('auto-detects high-refresh desktop monitors (144 Hz) and caps touch devices at 120 Hz', async () => {
  const runWithDt = async (dtMs, isTouch) => {
    document.body.innerHTML = '<div id="game"></div><div id="perf" hidden></div><p id="status"></p>';
    const player = document.createElement('div');
    player.tabIndex = 0;
    const load = vi.fn(async () => {});
    player.ruffle = () => ({load});
    window.RufflePlayer = {sources: {local: {createPlayer: () => player}}};
    const append = vi.spyOn(document.head, 'append').mockImplementation(script => { script.onload(); });
    const send = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
    let now = 1000;
    vi.stubGlobal('requestAnimationFrame', cb => setTimeout(() => { now += dtMs; cb(now); }, 0));
    vi.stubGlobal('matchMedia', query => ({matches: isTouch && query === '(pointer: coarse)'}));
    try {
      new Function(source)();
      window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8080', source: window, data: {
        type: 'arcade-launch', settings: {sound: false}, launch: {
          trusted: true, game: 'blocks-shell', shell_mode: '', root: '/arcade/v/package', frame_rate: 0, entry: 'shell.swf',
          origins: {}, callbacks: {}, session: 's', input: {targets: {}, keys: {}, buttons: {}},
        },
      }}));
      await vi.waitFor(() => expect(load).toHaveBeenCalled());
      return load.mock.calls[0][0].parameters.displayFps;
    } finally {
      append.mockRestore();
      send.mockRestore();
      vi.unstubAllGlobals();
      delete window.RufflePlayer;
    }
  };
  expect(await runWithDt(6.94, false)).toBe('144');
  expect(await runWithDt(4.17, false)).toBe('240');
  expect(await runWithDt(4.17, true)).toBe('120');
});
