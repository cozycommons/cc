/* Movie compatibility is confined to this frame and its installed package. */
const status = document.querySelector('#status');
// Allowed embedding origins are supplied by the server, not by any message.
const parents = __PARENT_ORIGINS__;
// Until a Commons page launches the game, a message is delivered only if the
// parent is one of the allowed origins; afterwards only to that page's origin.
const ancestor = location.ancestorOrigins?.[0];
let commons = parents.includes(ancestor) ? ancestor : null;
const send = (type, extra = {}) => {for (const origin of commons ? [commons] : parents) parent.postMessage({type, ...extra}, origin);};
let started = false;
let finished = false;
// Extra keys and gamepad buttons press the key the game already uses for that
// action. The launch carries the resolved bindings (backend/arcade/controls.py).
// Registered before Ruffle loads so the capture listener runs first.
//
// Every key is also held down for at least minHoldMs. Sprint's engine turns key
// events into on/off flags and reads them only in its fixed 20 ms logic ticks,
// which run inside frames; a keyup before the next tick erases the keydown.
// Analog boards with Rapid
// Trigger send hard drops as short as 6 ms, and at 60 fps about half of 9 ms
// taps were lost in a model of that loop. Holding back the keyup until a tick
// has certainly run makes such a tap count once.
const bindInput = ({targets, keys, buttons}, minHoldMs) => {
  let gameTarget = null; // Ruffle listens inside its shadow root, not on the host.
  const held = {}; // action -> number of extra inputs holding it
  const downAt = {}; // code -> timeStamp of its last keydown
  const lateUps = {}; // code -> {timer, up} for a keyup held back
  const flush = code => {
    const late = lateUps[code];
    if (!late) return;
    clearTimeout(late.timer); delete lateUps[code]; late.up();
  };
  // A game key's own keyup, sent late to where the original was headed.
  const replayUp = (original, target) => {
    const event = new KeyboardEvent('keyup', {code: original.code, key: original.key, location: original.location,
      shiftKey: original.shiftKey, ctrlKey: original.ctrlKey, altKey: original.altKey, metaKey: original.metaKey,
      bubbles: true, cancelable: true, composed: true});
    for (const name of ['keyCode', 'which']) Object.defineProperty(event, name, {get: () => original.keyCode});
    target.dispatchEvent(event);
  };
  const deepestFocus = () => {
    let element = document.activeElement;
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    return element || document.body;
  };
  const press = (type, action, repeat = false) => {
    const target = targets[action];
    if (!target) return;
    if (!repeat) {
      held[action] = Math.max(0, (held[action] || 0) + (type === 'keydown' ? 1 : -1));
      // Another input still holds this action, or it was already down.
      if (type === 'keyup' ? held[action] > 0 : held[action] > 1) return;
    }
    const event = new KeyboardEvent(type, {code: target.code, key: target.key, bubbles: true,
      cancelable: true, composed: true, repeat});
    // KeyboardEvent ignores keyCode/which in its init dictionary; Flash games read them.
    for (const name of ['keyCode', 'which']) Object.defineProperty(event, name, {get: () => target.key_code});
    (gameTarget?.isConnected ? gameTarget : deepestFocus()).dispatchEvent(event);
  };
  for (const type of ['keydown', 'keyup']) {
    addEventListener(type, event => {
      if (!event.isTrusted) return;
      gameTarget = event.composedPath()[0];
      const action = keys[event.code];
      if (type === 'keydown') {
        flush(event.code); // a held-back keyup goes first, so a quick second tap still counts
        if (!event.repeat) downAt[event.code] = event.timeStamp;
      } else {
        const wait = minHoldMs - (event.timeStamp - (downAt[event.code] ?? -Infinity));
        if (wait > 0) {
          event.preventDefault(); event.stopImmediatePropagation();
          const target = gameTarget;
          const up = action ? () => press('keyup', action) : () => replayUp(event, target);
          lateUps[event.code] = {up, timer: setTimeout(() => flush(event.code), wait)};
          return;
        }
      }
      if (!action) return;
      event.preventDefault(); event.stopImmediatePropagation();
      press(type, action, event.repeat);
    }, true);
  }
  if (!Object.keys(buttons).length || !navigator.getGamepads) return;
  // The left stick doubles as the d-pad (standard buttons 12-15).
  const stick = (pad, axis, sign) => sign * (pad.axes[axis] || 0) > 0.5;
  const pressed = pad => button => pad.buttons[button]?.pressed ||
    (button === 12 && stick(pad, 1, -1)) || (button === 13 && stick(pad, 1, 1)) ||
    (button === 14 && stick(pad, 0, -1)) || (button === 15 && stick(pad, 0, 1));
  const down = new Set(); // "pad:button" currently held
  const poll = () => {
    const now = new Set();
    for (const pad of navigator.getGamepads()) {
      if (!pad?.connected) continue;
      const isDown = pressed(pad);
      for (const button of Object.keys(buttons)) if (isDown(Number(button))) now.add(pad.index + ':' + button);
    }
    for (const id of now) if (!down.has(id)) press('keydown', buttons[id.split(':')[1]]);
    for (const id of down) if (!now.has(id)) press('keyup', buttons[id.split(':')[1]]);
    down.clear(); for (const id of now) down.add(id);
    requestAnimationFrame(poll);
  };
  requestAnimationFrame(poll);
};
const finish = () => {if (!finished) {finished = true; send('arcade-result');}};
// The player runtime belongs to the package version, so it loads only once the
// launch names that version, never from whatever version is active.
const loadPlayer = src => window.RufflePlayer?.newest ? Promise.resolve() : new Promise((resolve, reject) => {
  const script = document.createElement('script');
  script.src = src; script.onload = resolve; script.onerror = reject;
  document.head.append(script);
});
addEventListener('message', async event => {
  if (event.source !== parent || event.origin === 'null' || started || event.data?.type !== 'arcade-launch') return;
  if (!parents.includes(event.origin)) return;
  started = true; commons = event.origin;
  const {launch, settings} = event.data;
  try {
    // Frames that run a 20 ms tick are at most one tick plus one frame apart;
    // 2 ms covers timer jitter. 0 means the movie's own rate, unknown here, so
    // assume Flash's slowest common rate, 24 fps (Sprint's own is 30).
    bindInput(launch.input, 20 + 1000 / (launch.frame_rate || 24) + 2);
    // The launch names the pinned package version; its runtime, assets and game API live under it.
    const base = new URL(launch.root || '.', location.href).href.replace(/\/$/, '');
    await loadPlayer(base + '/player/ruffle.js');
    const player = window.RufflePlayer.newest().createPlayer();
    // Ruffle's ExternalInterface uses eval, which this frame deliberately disallows.
    // Observe the successful record acknowledgement without reading protocol bodies.
    const fetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await fetch(...args);
      if (response.ok && response.url === base + '/compat/api' && response.headers.get('X-Arcade-Run') === 'finished') finish();
      return response;
    };
    const rules = Object.entries(launch.origins).map(([origin, alias]) => [
      new RegExp('^https?://' + origin.replace(/[.*+?^$()|[\]\\]/g, '\\$&') + '/'),
      base + '/assets/' + alias + '/'
    ]);
    for (const origin of [...Object.keys(launch.origins), ...(launch.api_hosts || [])]) {
      rules.unshift([new RegExp('^https?://' + origin.replace(/[.*+?^$()|[\]\\]/g, '\\$&') + '/api(?:[?].*)?$'), base + '/compat/api']);
    }
    // Untrusted movies get no ExternalInterface (Ruffle installs it only with script
    // access and full networking) and no URL navigation. URLLoader, sockets and
    // loads stay available, fenced by this frame's connect-src.
    const trusted = launch.trusted === true;
    player.config = {publicPath: base + '/player/', autoplay: 'on', splashScreen: false,
      contextMenu: 'off', openUrlMode: 'deny', urlRewriteRules: rules,
      ...(launch.frame_rate ? {frameRate: launch.frame_rate} : {}),
      allowScriptAccess: trusted, allowNetworking: trusted ? 'all' : 'internal',
      unmuteOverlay: 'hidden', volume: settings.sound ? 1 : 0};
    // Names are imported from the legacy page into the private package.
    for (const [name, kind] of trusted ? Object.entries(launch.callbacks) : []) {
      window[name] = (...args) => {
        if (kind === 'result') finish();
        if (kind === 'error') { status.textContent = 'The game could not continue.'; send('arcade-error'); }
      };
    }
    document.querySelector('#game').append(player);
    await player.ruffle().load({url: base + '/assets/' + launch.entry,
      // Ruffle hands an object's values to the movie as they are. The original page
      // URL-encoded them for Flash's own decoding; doing that here garbles them.
      parameters: {sessionId: launch.session, sessionToken: '', loginId: '1',
        startParam: 'play', isForceLogin: 'true', isDemo: '', ip: '', externalId: launch.session,
        channelId: '0', timestamp: '0', numGamesToPlayAd: '0', isPrerollEnabled: 'false',
        isAnalyticsEnabled: 'false', apiUrl: base + '/compat/api', showChallenge: '0',
        prerollId: '-1', foeUserIds: '', blockedToByUserIds: '', theGamePath: ''}});
    status.textContent = '';
    player.focus();
  } catch {
    status.textContent = 'Unable to load the game package.';
    send('arcade-error');
  }
});
addEventListener('load', () => send('arcade-ready'));
