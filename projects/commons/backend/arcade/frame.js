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
// action. The launch carries the resolved bindings (projects/commons/backend/arcade/controls.py).
// Registered before Ruffle loads so the capture listener runs first.
const bindInput = ({targets, keys, buttons}) => {
  let gameTarget = null; // Ruffle listens inside its shadow root, not on the host.
  let player = null;
  const held = new Map(); // action -> set of physical, remapped, pad and touch sources
  const native = new Map(Object.entries(targets).map(([action, key]) => [key.code, action]));
  const deepestFocus = () => {
    let element = document.activeElement;
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    return element || document.body;
  };
  const transition = (type, action, source, repeat) => {
    const sources = held.get(action);
    if (type === 'keydown') {
      if (repeat) return Boolean(sources?.has(source)); // A key held across blur cannot re-arm itself.
      if (sources?.has(source)) return false;
      if (sources) {
        sources.add(source);
        return false;
      }
      held.set(action, new Set([source]));
      return true;
    }
    if (!sources?.delete(source) || sources.size) return false;
    held.delete(action);
    return true;
  };
  const dispatch = (type, action, repeat = false) => {
    const target = targets[action];
    const event = new KeyboardEvent(type, {code: target.code, key: target.key, bubbles: true,
      cancelable: true, composed: true, repeat});
    // KeyboardEvent ignores keyCode/which in its init dictionary; Flash games read them.
    for (const name of ['keyCode', 'which']) Object.defineProperty(event, name, {get: () => target.key_code});
    const receiver = (gameTarget?.isConnected ? gameTarget : null)
      || player?.shadowRoot?.activeElement
      || player?.shadowRoot?.querySelector?.('#container, canvas')
      || deepestFocus();
    receiver.dispatchEvent(event);
  };
  const press = (type, action, source, repeat = false) => {
    if (transition(type, action, source, repeat)) dispatch(type, action, repeat);
  };
  for (const type of ['keydown', 'keyup']) {
    addEventListener(type, event => {
      if (!event.isTrusted) return;
      gameTarget = event.composedPath()[0];
      const source = 'key:' + event.code;
      const direct = native.get(event.code);
      if (direct && transition(type, direct, source, event.repeat)) return; // Keep the normal native fast path.
      const action = keys[event.code];
      if (!direct && !action) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (action) press(type, action, source, event.repeat);
    }, true);
  }
  // The parent sends actions, never raw DOM input or an arbitrary key code.
  // A held touch is one game keydown; the movie owns DAS/ARR timing.
  let touchReady = false;
  let touchMode = false;
  const tellTouchMode = active => {
    touchMode = Boolean(active);
    if (player && typeof player.as3_touchActive === 'function') {
      try { player.as3_touchActive(touchMode); } catch {}
    }
  };
  addEventListener('message', event => {
    const {type, action, down, active} = event.data || {};
    if (event.source !== parent || event.origin !== commons) return;
    if (type === 'arcade-touch-mode' && typeof active === 'boolean') {
      tellTouchMode(active);
      return;
    }
    if (!touchReady || finished || type !== 'arcade-touch' || typeof action !== 'string' ||
        typeof down !== 'boolean' || !Object.hasOwn(targets, action)) return;
    if (down) {
      if (!touchMode) tellTouchMode(true);
    }
    press(down ? 'keydown' : 'keyup', action, 'touch:' + action);
  });
  // A physical key released while another window has focus never reports its keyup here.
  // Release non-touch sources on blur, while keeping held on-screen touch buttons intact
  // (TouchControls owns pointerup/pointercancel/pagehide cleanup in the parent).
  addEventListener('blur', () => {
    for (const [action, sources] of [...held.entries()]) {
      for (const source of [...sources]) {
        if (source.startsWith('touch:')) continue;
        sources.delete(source);
      }
      if (!sources.size) {
        held.delete(action);
        dispatch('keyup', action);
      }
    }
  });
  const enableTouch = host => {
    player = host;
    const target = deepestFocus();
    if (target !== document.body) gameTarget = target;
    touchReady = true;
    if (touchMode) tellTouchMode(true);
  };
  if (!Object.keys(buttons).length || !navigator.getGamepads) return enableTouch;
  // The left stick doubles as the d-pad (standard buttons 12-15).
  const stick = (pad, axis, sign) => sign * (pad.axes[axis] || 0) > 0.5;
  const pressed = pad => button => pad.buttons[button]?.pressed ||
    (button === 12 && stick(pad, 1, -1)) || (button === 13 && stick(pad, 1, 1)) ||
    (button === 14 && stick(pad, 0, -1)) || (button === 15 && stick(pad, 0, 1));
  const down = new Set(); // "pad:button" currently held
  let gamepadFrame = null;
  const poll = () => {
    const now = new Set();
    let connected = false;
    for (const pad of navigator.getGamepads()) {
      if (!pad?.connected) continue;
      connected = true;
      const isDown = pressed(pad);
      for (const button of Object.keys(buttons)) if (isDown(Number(button))) now.add(pad.index + ':' + button);
    }
    for (const id of now) if (!down.has(id)) press('keydown', buttons[id.split(':')[1]], 'pad:' + id);
    for (const id of down) if (!now.has(id)) press('keyup', buttons[id.split(':')[1]], 'pad:' + id);
    down.clear(); for (const id of now) down.add(id);
    gamepadFrame = connected ? requestAnimationFrame(poll) : null;
  };
  addEventListener('gamepadconnected', () => {
    if (gamepadFrame === null) gamepadFrame = requestAnimationFrame(poll);
  });
  poll();
  return enableTouch;
};
const finish = () => {if (!finished) {finished = true; send('arcade-result');}};
// Only the embedded player can see its canvas. Share its video, never the tab,
// and restrict remote input to the game's Player 2 keys.
function bindCoop(player) {
  const keys = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'KeyQ', 'KeyE']);
  let hosting = false;
  addEventListener('message', async event => {
    if (event.source !== parent || event.origin !== commons || event.data?.type !== 'arcade-coop-host' || hosting) return;
    const port = event.ports[0];
    if (!port) return;
    hosting = true;
    let peer, stream;
    const held = new Set();
    const press = (code, down) => {
      if (!keys.has(code) || typeof down !== 'boolean' || held.has(code) === down) return;
      if (down) held.add(code);
      else held.delete(code);
      const key = code === 'Space' ? ' ' : code.slice(-1).toLowerCase();
      const keyCode = key.toUpperCase().charCodeAt(0);
      const input = new KeyboardEvent(down ? 'keydown' : 'keyup', {code, key, bubbles: true, cancelable: true, composed: true});
      for (const name of ['keyCode', 'which']) Object.defineProperty(input, name, {value: keyCode});
      (player.shadowRoot.activeElement || player.shadowRoot.querySelector('canvas')).dispatchEvent(input);
    };
    const stop = () => {
      if (!hosting) return;
      hosting = false;
      for (const code of held) press(code, false);
      stream?.getTracks().forEach(track => track.stop());
      peer?.close();
      port.postMessage({type: 'closed'});
      port.close();
    };
    try {
      stream = player.shadowRoot.querySelector('canvas').captureStream(30);
      peer = new RTCPeerConnection();
      peer.addTrack(stream.getVideoTracks()[0], stream);
      const channel = peer.createDataChannel('player2');
      channel.onopen = () => port.postMessage({type: 'connected'});
      channel.onclose = stop;
      channel.onmessage = ({data}) => {
        if (typeof data !== 'string' || data.length > 64) return;
        try {
          const {code, down} = JSON.parse(data);
          press(code, down);
        } catch { /* Ignore malformed input from the remote player. */ }
      };
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === 'failed' || peer.connectionState === 'disconnected') stop();
      };
      peer.onicecandidate = ({candidate}) => {
        if (!candidate && hosting) port.postMessage({type: 'offer', sdp: peer.localDescription.sdp});
      };
      port.onmessage = ({data}) => {
        if (data.type === 'stop') stop();
        if (data.type === 'answer') peer.setRemoteDescription(data).catch(stop);
      };
      await peer.setLocalDescription(await peer.createOffer());
    } catch { stop(); }
  });
}

// The player runtime belongs to the package version, so it loads only once the
// launch names that version, never from whatever version is active.
function loadPlayer(src, pinnedSource) {
  if (!pinnedSource) {
    const existing = window.RufflePlayer?.newest?.();
    if (existing) return Promise.resolve(existing);
  }
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = () => {
      // Ruffle's extension can win newest() even after our script loads. Only
      // the package's self-hosted source is the build the launch was tested with.
      const source = pinnedSource ? window.RufflePlayer?.sources?.local : window.RufflePlayer?.newest?.();
      if (source) resolve(source);
      else reject(new Error('Ruffle did not register a player'));
    };
    script.onerror = reject;
    document.head.append(script);
  });
}
// This entry point is called only by the pinned, no-eval Practice player.
function bindPractice(player) {
  let serial = 0;
  let live = null;
  let starting = false;
  window.arcadePracticeCall = (name, args) => {
    if (name === 'blocksCoachEnabled') return true;
    if (name !== 'blocksCoachEvent') return;
    const event = args?.[0];
    if (event?.type === 'spawn' && Number.isSafeInteger(event.seq)) {
      live = {serial: ++serial, seq: event.seq};
      send('arcade-coach-spawn', {serial, board: event.board, current: event.piece,
        hold: event.hold, queue: event.next, canHold: !event.after_hold});
    } else if (['layout', 'lock', 'end'].includes(event?.type)) {
      live = null;
      send('arcade-coach-clear');
    }
  };
  addEventListener('message', event => {
    if (event.origin !== commons || event.source !== parent) return;
    const {type, serial: id, ghosts} = event.data || {};
    if (type === 'arcade-practice-start' && !live && !starting && !finished) {
      starting = true;
      player.focus({preventScroll: true});
      const target = player.shadowRoot?.activeElement || player;
      const enter = kind => {
        const key = new KeyboardEvent(kind, {key: 'Enter', code: 'Enter', bubbles: true, composed: true});
        for (const field of ['keyCode', 'which']) Object.defineProperty(key, field, {value: 13});
        target.dispatchEvent(key);
      };
      enter('keydown');
      setTimeout(() => {enter('keyup'); starting = false;}, 90);
    }
    if (type === 'arcade-coach-plan' && live && live.serial === id && Array.isArray(ghosts)) {
      player.ruffle().callExternalInterface('as3_coachOverlay', {
        v: 1, seq: live.seq, layers: [{id: 'plan', until: 'lock', items: ghosts.slice(0, 2)}],
      });
    }
  });
}

// Enable the movie's own timed input queue only for the opponent in unranked Battle.
function bindBattlePractice(player) {
  let pending;
  let serial = 0;
  const actionsAllowed = new Set(['L', 'R', 'DL', 'DR', 'CW', 'CCW', 'SD', 'HD', 'HOLD']);
  window.arcadePracticeCall = (name, args) => {
    const event = args?.[0];
    if (name === 'blocksCoachBot' && event?.v === 1 && event.input === 1 && event.players === 2) return [1];
    if (name !== 'blocksCoachEvent' || event?.player !== 1) return;
    if (event.type === 'spawn' && !event.after_hold && Number.isSafeInteger(event.seq)) {
      pending = {serial: ++serial, seq: event.seq};
      send('arcade-bot-spawn', {serial, spawn: event});
    } else if (event.type === 'lock' || event.type === 'end') {
      pending = null;
    }
  };
  addEventListener('message', event => {
    if (finished || event.origin !== commons || event.source !== parent) return;
    const {type, serial: id, actions, delay, pace} = event.data || {};
    if (type !== 'arcade-bot-input' || !pending || id !== pending.serial ||
        !Array.isArray(actions) || actions.length > 32 || actions.at(-1) !== 'HD' ||
        !actions.every(action => actionsAllowed.has(action)) ||
        !Number.isInteger(delay) || delay < 0 || delay > 1400 ||
        !Number.isInteger(pace) || pace < 20 || pace > 110) return;
    const {seq} = pending;
    pending = null;
    const result = player.ruffle().callExternalInterface('as3_coachInput', {
      v: 1, player: 1, seq, actions, delay_ms: delay, pace_ms: pace, deadline_ms: 1500,
    });
    if (result?.ok) send('arcade-bot-in-play');
  });
}

// Live rooms: the movie's flash.net.Socket to the launch's rooms address becomes a
// binary WebSocket to this origin's byte stream. Ruffle does this itself, no eval.
function roomsProxy(rooms) {
  if (!rooms) return [];
  const stream = new URL('/arcade/rooms/stream', location.href);
  stream.protocol = stream.protocol === 'https:' ? 'wss:' : 'ws:';
  return [{host: rooms.host, port: rooms.port, proxyUrl: stream.href}];
}

// Flashvars for the movie's rooms (blocks-and-friends docs/ROOMS.md). A challenge link
// reopens this cabinet on the Commons page with the join code in `room`.
const text = value => typeof value === 'string' && value !== '';
function roomsVars(rooms) {
  if (!rooms) return {};
  return {roomsHost: rooms.host, roomsPort: String(rooms.port),
    ...(text(rooms.room) ? {room: rooms.room} : {}),
    ...(text(rooms.room) && rooms.rejoin === true ? {roomRejoin: '1'} : {}),
    ...(text(rooms.game) ? {roomsLink: commons + '/arcade?game=' + encodeURIComponent(rooms.game) + '&room={code}'} : {})};
}

function playerVars(player) {
  if (!player || typeof player !== 'object') return {};
  return {...(text(player.name) ? {playerName: player.name} : {}),
    ...(text(player.avatar) ? {playerAvatar: player.avatar} : {}),
    ...(Number.isSafeInteger(player.rank) && player.rank > 0 ? {playerRank: String(player.rank)} : {}),
    ...(Number.isSafeInteger(player.half_stars) && player.half_stars >= 0 ? {playerHalfStars: String(player.half_stars)} : {})};
}

const SHELL_TABS = {rstris: 'hub', '': 'hub', sprint: 'sprint', marathon: 'marathon', battle: 'battle',
  practice: 'practice', 'shell-practice': 'practice', room: 'room',
  ultra: 'hub', survival: 'hub', mono: 'hub', nblox: 'hub'};
function bindShellMode() {
  window.arcadePracticeCall = (name, args) => {
    const mode = args?.[0];
    if (name === 'blocksShellMode' && typeof mode === 'string' && Object.hasOwn(SHELL_TABS, mode)) {
      send('arcade-shell-mode', {mode: SHELL_TABS[mode]});
    }
  };
}

addEventListener('message', async event => {
  if (event.source !== parent || event.origin === 'null' || started || event.data?.type !== 'arcade-launch') return;
  if (!parents.includes(event.origin)) return;
  started = true; commons = event.origin;
  const {launch, settings} = event.data;
  try {
    const shelled = launch.trusted === true && launch.game === 'blocks-shell';
    if (shelled) document.body.dataset.shell = '';
    const enableTouch = bindInput(shelled ? {...launch.input, keys: {}} : launch.input);
    // The launch names the pinned package version; its runtime, assets and game API live under it.
    const base = new URL(launch.root || '.', location.href).href.replace(/\/$/, '');
    const practicing = launch.trusted === true && launch.game === 'practice';
    const battlePractice = launch.trusted === true && launch.game === 'battle-practice';
    const pinnedPractice = practicing || battlePractice;
    const bridged = pinnedPractice || (shelled && launch.bridge === true);
    const runtime = await loadPlayer(base + '/player/' + (bridged ? 'ruffle-practice-v1.js' : 'ruffle.js'), pinnedPractice || shelled);
    const player = runtime.createPlayer();
    // Ruffle's ExternalInterface uses eval, which this frame deliberately disallows.
    // Observe the successful record acknowledgement without reading protocol bodies.
    const fetch = window.fetch.bind(window);
    const recorded = new Set();
    window.fetch = async (...args) => {
      const response = await fetch(...args);
      if (response.ok && response.url === base + '/compat/api' && response.headers.get('X-Arcade-Run') === 'finished') {
        if (!shelled) finish();
        else {
          const run = response.headers.get('X-Arcade-Run-Id');
          if (run && !recorded.has(run)) {
            // No finished latch in the shell: it can Retry or change mode.
            recorded.add(run);
            send('arcade-result', {run});
          }
        }
      }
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
    const rooms = launch.rooms && typeof launch.rooms.host === 'string' && Number.isInteger(launch.rooms.port)
      ? launch.rooms : null;
    player.config = {publicPath: base + '/player/', autoplay: 'on', splashScreen: false,
      contextMenu: 'off', openUrlMode: 'deny', urlRewriteRules: rules,
      ...(!shelled && launch.frame_rate ? {frameRate: launch.frame_rate} : {}),
      allowScriptAccess: trusted, allowNetworking: trusted ? 'all' : 'internal',
      unmuteOverlay: 'hidden', volume: settings.sound ? 1 : 0, socketProxy: roomsProxy(rooms)};
    // Names are imported from the legacy page into the private package.
    for (const [name, kind] of trusted ? Object.entries(launch.callbacks) : []) {
      window[name] = () => {
        if (kind === 'result') finish();
        if (kind === 'error') { status.textContent = 'The game could not continue.'; send('arcade-error'); }
      };
    }
    if (practicing) bindPractice(player);
    if (battlePractice) bindBattlePractice(player);
    if (shelled && bridged) bindShellMode();
    // A hidden tab or another window takes the keys without a word to the movie. Taking
    // focus from the player tells the shell (its keys-lost hook), which pauses a solo run
    // and shows its keys-off notice in a room match. A key from here could not: Esc and P
    // toggle pause and mean Back and Play in the shell's menus.
    if (shelled) {
      const release = () => {
        if (!document.hidden && document.hasFocus()) return;
        let element = document.activeElement;
        while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
        if (element !== player) element?.blur?.();
        player.blur();
      };
      document.addEventListener('visibilitychange', release);
      addEventListener('blur', release);
    }
    document.querySelector('#game').append(player);
    if (shelled) {
      addEventListener('message', event => {
        const {type, target} = event.data || {};
        if (event.source !== parent || event.origin !== commons ||
            type !== 'arcade-shell-go' || typeof target !== 'string') return;
        if (typeof player.as3_shellGo === 'function') {
          try { player.as3_shellGo(target); } catch {}
          player.focus({preventScroll: true});
        }
      });
    }
    await player.ruffle().load({url: base + '/assets/' + launch.entry,
      // Ruffle hands an object's values to the movie as they are. The original page
      // URL-encoded them for Flash's own decoding; doing that here garbles them.
      parameters: {...(shelled && launch.shell_mode ? {startMode: launch.shell_mode} : {}),
        ...playerVars(launch.player),
        ...roomsVars(rooms),
        ...(launch.state_sync === true ? {stateUrl: base + '/compat/state'} : {}),
        sessionId: launch.session, sessionToken: '', loginId: '1',
        startParam: 'play', isForceLogin: 'true', isDemo: '', ip: '', externalId: launch.session,
        channelId: '0', timestamp: '0', numGamesToPlayAd: '0', isPrerollEnabled: 'false',
        isAnalyticsEnabled: 'false', apiUrl: base + '/compat/api', showChallenge: '0',
        prerollId: '-1', foeUserIds: '', blockedToByUserIds: '', theGamePath: ''}});
    status.textContent = '';
    player.focus({preventScroll: true});
    enableTouch(player);
    if (launch.coop && launch.game === 'boxhead-2play') bindCoop(player);
    send('arcade-input-ready');
  } catch {
    status.textContent = 'Unable to load the game package.';
    send('arcade-error');
  }
});
addEventListener('load', () => send('arcade-ready'));
