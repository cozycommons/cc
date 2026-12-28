(() => {
  const tag = document.currentScript;
  const page = window.parent !== window ? window.parent : null;
  const files = JSON.parse(tag.dataset.files || '{}');
  const blobs = JSON.parse(tag.dataset.blobs || '{}');
  const says = JSON.parse(tag.dataset.says || '[]');
  const { game } = tag.dataset;
  let host = document.getElementById('cozy-load');
  const drawn = host.querySelector('template');
  if (drawn && !host.shadowRoot) {
    host.attachShadow({ mode: 'open' }).append(drawn.content);
    drawn.remove();
  }
  const blank = [host.cloneNode(false), host.shadowRoot.innerHTML];

  const SLOW_MS = 9000;
  const PLAY_MS = 3500;
  const STILL_MS = 30000;
  const CREEP_MS = 9000;
  const TICK_MS = 100;
  const EASE = 0.35;
  const KEPT = 'cozy-load';
  const KEPT_MS = 60000;
  const TOOK = `cozy-load-took-${game}`;
  const TOOK_MS = 6000;
  const CEILING = 0.98;
  const START = 0.12;
  const total = Object.values(files).reduce((sum, size) => sum + size, 0) || 1;
  const got = new Set();
  let began = performance.now();
  let parts = { page: 1, later: Number(tag.dataset.later) || 0 };
  let reached = { page: 0 };
  let current = '';
  let currentAt = 0;
  let counted = false;
  let from = 0;
  let aside = '';
  let timer = 0;
  let cover;
  let bar;
  let step;
  let percent;
  let more;
  let again;
  let label = '';
  let real = 0;
  let shown = 0;
  let movedAt = began;
  let held = false;
  let done = false;
  let failed = '';
  let broken = '';
  let scriptMissing = false;
  let slow = '';
  let toy = null;
  let toyTimer = 0;

  // The last things that happened here, for the report of a failure. They stay in this page until there is one.
  // The secrets are the list of projects/perf/src/contract.ts, held to the same packages/cozy-perf/tests/scrub-vectors.json.
  const SECRETS = [
    [/\b(blob|data):[^\s"'`)]+/gi, '$1:'],
    [/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/"'`)?#]*/gi, ''],
    [/\?(?=[^\s"'`)>.])[^\s"'`)]*?(?=(?::\d+){1,2}(?:[\s"'`)]|$)|[\s"'`)]|$)/g, ''],
    [/([\w/.-])#(?=[^\s"'`)])[^\s"'`)]*?(?=(?::\d+){1,2}(?:[\s"'`)]|$)|[\s"'`)]|$)/g, '$1'],
    [/(\/arcade\/[ws]|\/fridge\/c)\/[^/\s"'`):]+/gi, '$1/<ticket>'],
    [/\bBearer\s+[^\s"'`,;)]+/gi, 'Bearer <secret>'],
    [/\beyJ[\w-]+(?:\.[\w-]+)*/g, '<secret>'],
    [/(^|[^a-z0-9]|%2F)(?:(?:wl|wp|pt1)\.[\w.-]{6,}|cc[a-z]_[\w-]{6,})/gi, '$1<secret>'],
    [/\b([\w-]{0,20}(?:token|ticket|secret|password|session|signature|profile|auth|code|key))=[^\s"'`&,;)]+/gi, '$1=<secret>'],
    [/\b([\w-]{0,20}(?:token|ticket|secret|password|authorization|cookie|api_?key)["']?\s*:\s*["']?)(?!Bearer)[^\s"'`,;)}]+/gi, '$1<secret>'],
    [/[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63})+/g, '<email>'],
    [/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<ip>'],
    [/\b(?:(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}(?::[0-9a-f]{1,4}){1,7})\b/gi, '<ip>'],
    [/([\\/](?:Users|home)[\\/])[^\\/\s]+/g, '$1<user>'],
  ];
  const FILE_NAME = /^(?:[a-z]+\d{0,3}|\d{1,4})(?:[_-](?:[a-z]+\d{0,3}|\d{1,4}))+$/i;
  const BUILT_FILE = /^[a-z_]+-[\w-]{8}$/i;
  const MOST_CRUMBS = 12;
  const MOST_SAID = 4;
  const SAID_MS = 250;
  const FAULT_MS = 5000;
  const crumbs = [];
  let fault = null;
  let lostFile = '';
  let saidAt = -Infinity;

  function scrub(value, most) {
    const text = String(value);
    let clean = text.length > 4000 ? text.slice(0, 4000).replace(/\S+$/, '') : text;
    clean = clean.replace(/[^\x20-\x7e\n]/g, ' ');
    for (const [secret, instead] of SECRETS) clean = clean.replace(secret, instead);
    return clean.replace(/[\w-]{20,}/g, (run, at, all) => {
      const named = FILE_NAME.test(run) || (BUILT_FILE.test(run) && /^\.(?:m?js|css|wasm)/.test(all.slice(at + run.length)));
      return run.length >= 40 || (/\d/.test(run) && !named) ? '<id>' : run;
    }).replace(/ {2,}/g, ' ').trim().slice(0, most);
  }

  // Says files the way the game does: a shared file by its name, and the game's own ones without its address.
  function local(text) {
    return String(text).slice(0, 4000).replace(/@(?=[a-z]{2,20}:|\[)/gi, ' @ ')
      .replace(/[^\s"'()]{0,300}\/b\/([0-9a-f]{64})\.\w{1,8}/g, (_all, hash) => blobs[hash] || 'b/<id>')
      .split(versioned).join('').split(base).join('');
  }

  function crumb(kind, text = '') {
    const said = scrub(`${kind}${text && ':'}${local(text)}`.replace(/\n/g, ' '), 105);
    if (crumbs[crumbs.length - 1]?.said === said) return;
    const lines = crumbs.filter((each) => each.kind === 'console.error');
    if (kind === 'console.error' && lines.length >= MOST_SAID) crumbs.splice(crumbs.indexOf(lines[0]), 1);
    crumbs.push({ kind, said, at: performance.now() });
    if (crumbs.length > MOST_CRUMBS) crumbs.shift();
  }

  function framesOf(stack) {
    const lines = local(stack || '').split('\n');
    const frames = lines.filter((line) => /^\s*at /.test(line));
    return (frames.length ? frames : lines.filter((line) => /@|:\d+(?::\d+)?\)?$/.test(line)))
      .slice(0, 6).map((line) => scrub(line, 115)).join('\n');
  }

  function blame(error, where = '') {
    const words = typeof error === 'string' ? error : `${error?.name || 'Error'}: ${error?.message || 'no message'}`;
    fault = { at: performance.now(), detail: scrub(local(`${words} ${where}`).replace(/\n/g, ' '), 240), stack: framesOf(typeof error === 'object' ? error?.stack : '') };
    return words;
  }

  // Watching a game must never be what breaks it.
  const quietly = (work) => (...args) => { try { work(...args); } catch {} };

  const lose = quietly((url, matters) => {
    const name = scrub(fileOf(url) || local(url), 160);
    if (matters || !lostFile) lostFile = name;
    crumb('res-fail', name);
  });

  function evidence(text) {
    const now = performance.now();
    const known = fault && (broken || now - fault.at < FAULT_MS) ? fault : null;
    crumb('failed', `${text} at ${Math.round(shown * 100)}%`);
    return {
      errorDetail: known?.detail || scrub(local(text), 240),
      ...(known?.stack && { stack: known.stack }),
      ...(lostFile && { failedAsset: lostFile }),
      breadcrumbs: crumbs.map(({ at, said }) => `+${(at / 1000).toFixed(1)}s ${said}`),
      clock: now / 1000,
    };
  }

  // A report without its evidence is still a report.
  function report(more_) {
    let found = {};
    try { found = evidence(failed); } catch {}
    tell('cozy-game-failed', { text: failed, ...more_, ...found });
  }

  function sparkle(event) {
    if (failed || cover.classList.contains('has-room') || event.target.closest('button')) return;
    const pops = cover.querySelector('.cozy-load-pops');
    const rect = cover.getBoundingClientRect();
    const dot = document.createElement('span');
    dot.className = 'cozy-load-pop';
    dot.style.left = `${event.clientX - rect.left}px`;
    dot.style.top = `${event.clientY - rect.top}px`;
    pops?.append(dot);
    setTimeout(() => dot.remove(), 600);
  }

  // Something to play with while the game loads. A launcher that frames this page shows its own.
  async function openToy() {
    if (toy || done || failed) return;
    const room = cover;
    toy = { destroy() {} };
    try {
      const { mountToy } = await import(new URL('cozy-toy.mjs', tag.src || location.href).href);
      if (done || failed || room !== cover) { toy = null; return; }
      const place = document.createElement('section');
      place.className = 'cozy-toy';
      place.tabIndex = 0;
      place.setAttribute('aria-label', 'Play while you wait');
      cover.classList.add('has-room');
      cover.prepend(place);
      toy = mountToy(place);
    } catch {
      toy = null;
      cover.classList.remove('has-room');
    }
  }

  function closeToy() {
    clearTimeout(toyTimer);
    toy?.destroy();
    toy = null;
    cover.querySelector('.cozy-toy')?.remove();
    cover.classList.remove('has-room');
  }

  function bind() {
    cover = host.shadowRoot.querySelector('.cozy-load');
    const find = (name) => cover.querySelector(`.cozy-load-${name}`);
    [bar, step, percent, more, again] = [find('bar'), find('step').firstElementChild, find('step').lastElementChild, find('more'), find('again')];
    again.addEventListener('click', retry);
    cover.addEventListener('pointerdown', sparkle);
    if (page) cover.classList.remove('has-room');
    else if (cover.classList.contains('has-room')) void openToy();
    else toyTimer = setTimeout(openToy, PLAY_MS);
    timer = setInterval(tick, TICK_MS);
  }

  function kept() {
    try {
      const { path, at, when } = JSON.parse(sessionStorage.getItem(KEPT));
      sessionStorage.removeItem(KEPT);
      return path === location.pathname && Date.now() - when < KEPT_MS ? Math.min(CEILING, at) : 0;
    } catch {
      return 0;
    }
  }

  const pageAt = () => (1 - START) * Math.min(1, [...got].reduce((sum, name) => sum + files[name], 0) / total);
  const saying = () => label || says[Math.min(says.length - 1, Math.floor(shown * says.length))] || 'Loading';
  const tell = (type, more_ = {}) => page?.postMessage({ type, game, ...more_ }, '*');

  function draw() {
    const said = saying();
    cover.style.setProperty('--load-at', shown.toFixed(3));
    const whole = done ? 100 : Math.min(99, Math.round(shown * 100));
    bar.setAttribute('aria-valuenow', whole);
    if (step.textContent !== said) step.textContent = said;
    percent.textContent = `${whole}%`;
    more.textContent = failed || slow || aside;
    cover.classList.toggle('is-failed', Boolean(failed));
    again.hidden = !failed && performance.now() - movedAt < STILL_MS;
    if (!failed) tell('cozy-game-progress', { at: shown, label: said, more: slow || aside, failed: false, again: !again.hidden });
  }

  const took = (() => {
    try { return JSON.parse(localStorage.getItem(TOOK)) || {}; } catch { return {}; }
  })();

  // A step that cannot count its work moves by how long it took last time.
  function enter(name) {
    if (name === current) return;
    const now = performance.now();
    if (current) took[current] = Math.round(now - currentAt);
    [current, currentAt, counted] = [name, now, false];
    if (name) crumb('stage', name);
  }

  function guess() {
    if (!current || counted) return;
    const part = 0.9 * (1 - Math.exp(-1.6 * (performance.now() - currentAt) / Math.max(400, took[current] || TOOK_MS)));
    reached[current] = Math.max(reached[current] || 0, part);
  }

  function measure() {
    guess();
    const weight = Object.values(parts).reduce((sum, value) => sum + value, 0);
    const now = Object.entries(parts).reduce((sum, [name, value]) => sum + value * (reached[name] || 0), 0) / weight * (1 - from) + from;
    if (now > real + 0.0005) {
      real = now;
      movedAt = performance.now();
      slow = '';
    }
  }

  function tick() {
    if (done || failed) return;
    measure();
    const waited = performance.now() - movedAt;
    const creep = Math.min(0.08, (CEILING - real) / 2) * (1 - Math.exp(-waited / CREEP_MS));
    const target = Math.min(CEILING, real + Math.max(0, creep));
    if (target > shown) shown = target - shown < 0.002 ? target : shown + (target - shown) * EASE;
    if (navigator.onLine === false) slow = 'No internet. The game carries on when it is back.';
    else if (waited > STILL_MS) slow = 'This is taking much longer than usual.';
    else if (!aside && performance.now() - began > SLOW_MS) slow = 'Still loading. The first time takes the longest.';
    draw();
  }

  function leave() {
    clearInterval(timer);
    clearTimeout(toyTimer);
    const [old, screen, played] = [host, cover, toy];
    toy = null;
    old.style.pointerEvents = 'none';
    setTimeout(() => screen.classList.add('is-done'), 220);
    setTimeout(() => { played?.destroy(); old.remove(); }, 650);
  }

  function ready() {
    if (done) return;
    done = true;
    failed = '';
    shown = 1;
    slow = '';
    aside = '';
    label = '';
    draw();
    crumb('ready');
    tell('cozy-game-ready');
    dispatchEvent(new Event('cozy-load-ready'));
    enter('');
    try { if (Object.keys(took).length) localStorage.setItem(TOOK, JSON.stringify(took)); } catch {}
    leave();
  }

  function fail(text) {
    if (done || failed) return;
    failed = String(text || 'The game did not load.').slice(0, 200);
    closeToy();
    draw();
    report({ scriptMissing });
  }

  function crash(text) {
    if (!done) return fail(text);
    if (failed) return;
    failed = String(text || 'The game stopped unexpectedly.').slice(0, 200);
    report({ scriptMissing: false, midPlay: true });
    if (page) return;
    if (!host.isConnected) {
      host = blank[0].cloneNode(false);
      host.attachShadow({ mode: 'open' }).innerHTML = blank[1];
      document.body.append(host);
      cover = host.shadowRoot.querySelector('.cozy-load');
      const find = (name) => cover.querySelector(`.cozy-load-${name}`);
      [bar, step, percent, more, again] = [find('bar'), find('step').firstElementChild, find('step').lastElementChild, find('more'), find('again')];
      again.addEventListener('click', retry);
    }
    closeToy();
    cover.classList.remove('is-done');
    host.style.pointerEvents = '';
    draw();
  }

  function retry() {
    held = false;
    location.reload();
  }

  const frames = (count) => new Promise((ok) => {
    const next = () => { count -= 1; if (count < 0) ok(); else requestAnimationFrame(next); };
    if (document.hidden) setTimeout(ok, 500); else next();
  });

  window.cozyLoad = {
    get done() { return done; },
    get at() { return shown; },
    plan(next, text = '') {
      held = true;
      parts = { page: 1, ...next };
      crumb('plan', Object.keys(next || {}).join(' '));
      aside = text;
      measure();
    },
    again(next, text = '') {
      if (!done) return this.plan(next, text);
      host = blank[0].cloneNode(false);
      host.attachShadow({ mode: 'open' }).innerHTML = blank[1];
      document.body.append(host);
      [began, movedAt] = [performance.now(), performance.now()];
      [real, shown, from, label, done, failed] = [0, 0, 0, '', false, ''];
      reached = { page: 1 };
      bind();
      this.plan(next, text);
      return tick();
    },
    step(name, at, text) {
      if (done) return;
      held = true;
      failed = '';
      const names = Object.keys(parts);
      if (!names.includes(name)) parts[name] = 1;
      for (const before of names.slice(0, Math.max(0, names.indexOf(name)))) reached[before] = 1;
      enter(name);
      if (at > 0) counted = true;
      if (Number.isFinite(at)) reached[name] = Math.max(reached[name] || 0, Math.min(1, Math.max(0, at)));
      if (text !== undefined) label = String(text).slice(0, 80);
      tick();
    },
    ready,
    fail: crash,
  };

  const base = new URL('.', location.href).href;
  const versioned = tag.dataset.root ? new URL(tag.dataset.root, location.href).href : base;
  function fileOf(url = '') {
    const shared = blobs[/\/b\/([0-9a-f]{64})\./.exec(url)?.[1]];
    const root = [versioned, base].find((each) => url.startsWith(each));
    const name = shared || (root ? url.slice(root.length).split(/[?#]/)[0] : '');
    return name in files ? name : '';
  }
  function note(url) {
    const name = fileOf(url);
    if (name) got.add(name);
    reached.page = Math.max(reached.page, pageAt());
  }
  performance.getEntriesByType('resource').forEach(({ name }) => note(name));
  const observer = typeof PerformanceObserver === 'function' ? new PerformanceObserver((list) => {
    list.getEntries().forEach(({ name, responseStatus }) => {
      note(name);
      if (responseStatus >= 400) lose(name);
    });
    tick();
  }) : null;
  observer?.observe({ type: 'resource' });

  const gameScript = (url = '') => Boolean(
    fileOf(url)
    || (url && !/cozy-(?:perf|load|toy)/.test(url) && (url.startsWith(base) || url.startsWith(versioned) || url.startsWith('blob:'))),
  );
  const isWasmCrash = (err) => {
    const name = err?.name || '';
    return name === 'RuntimeError' || name === 'CompileError' || name === 'LinkError'
      || (typeof WebAssembly !== 'undefined' && (err instanceof WebAssembly.RuntimeError || err instanceof WebAssembly.CompileError || err instanceof WebAssembly.LinkError));
  };

  const witness = quietly((event) => {
    const { target } = event;
    if (event instanceof ErrorEvent) {
      const where = event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : '';
      crumb('error', blame(event.error || event.message, where));
    } else if (target?.src || target?.href) lose(target.src || target.href, target.tagName === 'SCRIPT');
  });
  const hear = quietly((args) => {
    const now = performance.now();
    if (now - saidAt < SAID_MS) return;
    saidAt = now;
    const error = args.find((each) => each instanceof Error);
    if (error && !(fault && now - fault.at < SAID_MS)) blame(error);
    const words = args.slice(0, 6).filter((each) => each instanceof Error || ['string', 'number'].includes(typeof each));
    crumb('console.error', words.map((each) => (each instanceof Error ? `${each.name}: ${each.message}` : each)).join(' ') || 'something');
  });
  const complain = console.error;
  console.error = function heard(...args) {
    hear(args);
    return complain.apply(this, args);
  };

  addEventListener('error', (event) => {
    witness(event);
    const { target } = event;
    if (!done) {
      if (target?.tagName === 'SCRIPT') {
        if (fileOf(target.src)) {
          scriptMissing = true;
          broken = 'Part of the game did not arrive. Check your internet, then try again.';
        }
      } else if (event instanceof ErrorEvent && !broken && fileOf(event.filename)) broken = 'The game could not start on this device.';
      return;
    }
    if (failed) return;
    if (event instanceof ErrorEvent && (isWasmCrash(event.error) || (gameScript(event.filename) && event.message !== 'Script error.'))) {
      crash('The game stopped unexpectedly.');
    }
  }, true);
  addEventListener('unhandledrejection', (event) => {
    quietly(() => crumb('rejection', blame(event.reason)))();
    if (failed || !isWasmCrash(event.reason)) return;
    crash('The game stopped unexpectedly.');
  });
  let glLostTimer = 0;
  document.addEventListener('webglcontextlost', () => {
    quietly(() => crumb(blame('webgl-lost')))();
    if (failed) return;
    clearTimeout(glLostTimer);
    glLostTimer = setTimeout(() => crash('Graphics stopped on this device.'), 3000);
  }, true);
  document.addEventListener('webglcontextrestored', () => { clearTimeout(glLostTimer); fault = null; crumb('webgl-restored'); }, true);
  addEventListener('load', async () => {
    if (held || done) return;
    reached.page = 1 - START / 2;
    await frames(3);
    if (held || done) return;
    if (broken) fail(broken);
    else ready();
  });
  addEventListener('online', () => { slow = ''; crumb('online'); });
  addEventListener('offline', () => crumb('offline'));
  document.addEventListener('visibilitychange', () => crumb(document.hidden ? 'hidden' : 'visible'));
  addEventListener('pagehide', () => {
    if (!held || done || failed) return;
    try { sessionStorage.setItem(KEPT, JSON.stringify({ path: location.pathname, at: shown, when: Date.now() })); } catch {}
  });
  from = kept();
  shown = from;
  bind();
  tick();
})();
