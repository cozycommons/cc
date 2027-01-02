(() => {
  const tag = document.currentScript;
  const page = window.parent !== window ? window.parent : null;
  const files = JSON.parse(tag.dataset.files || '{}');
  const blobs = JSON.parse(tag.dataset.blobs || '{}');
  const says = JSON.parse(tag.dataset.says || '[]');
  const { game, toy: meadow = '', ingest = '', build = '' } = tag.dataset;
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
  // The patterns match projects/perf/src/contract.ts, held to the same packages/cozy-perf/tests/scrub-vectors.json.
  const REDACT_RULES = [
    [/\b(blob|data):[^\s"'`)]+/gi, '$1:'],
    [/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/"'`)?#]*/gi, ''],
    [/\?(?=[^\s"'`)>.])[^\s"'`)]*?(?=(?::\d+){1,2}(?:[\s"'`)]|$)|[\s"'`)]|$)/g, ''],
    [/([\w/.-])#(?=[^\s"'`)])[^\s"'`)]*?(?=(?::\d+){1,2}(?:[\s"'`)]|$)|[\s"'`)]|$)/g, '$1'],
    [/(^|[^a-z0-9_-])(\/?(?:arcade\/[ws]|fridge\/c))\/[^/\s"'`):?#]+/gi, '$1$2/<ticket>'],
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
    for (const [pattern, instead] of REDACT_RULES) clean = clean.replace(pattern, instead);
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

  // A page of its own has no launcher to report for it, so it makes its own photo code and tells Perf itself. All of it is
  // here and not in a file for later, because the network is often what failed. The code is the one of
  // packages/cozy-perf/src/photoCode.mjs, and `cozyLoad.test.js` holds the two together.
  const STAGES = { connect: 0, auth: 1, manifest: 2, download: 3, warm: 4, play: 7 };
  const CLASSES = { offline: 3, network: 4, game_error: 12, gpu: 13 };
  const SYMBOLS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const OUTBOX = 'cozy-load-outbox';
  const OUTBOX_MS = 86400000;
  const MOST_KEPT = 8;
  const MOST_BYTES = 3900;
  const incidents = {};
  let trace = '';
  let unsent = [];
  let stores = true;
  let sending = false;

  // An agent or test browser still gets its screen and photo code, and keeps and sends nothing.
  const automated = navigator.webdriver === true;

  const newId = () => [...crypto.getRandomValues(new Uint8Array(8))].map((byte) => byte.toString(16).padStart(2, '0')).join('');

  function photoCode(stage, errorClass) {
    const bits = (value, width) => value.toString(2).padStart(width, '0');
    const all = bits(STAGES[stage], 3) + bits(CLASSES[errorClass], 4) + bits(parseInt(trace.slice(0, 7), 16), 28);
    const values = all.match(/.{5}/g).map((five) => parseInt(five, 2));
    values.push(values.reduce((sum, value) => ((sum ^ value) << 1) ^ ((sum ^ value) > 15 ? 37 : 0), 0));
    const body = values.map((value) => SYMBOLS[value]).join('');
    return `CZ-${body.slice(0, 4)}-${body.slice(4)}`;
  }

  // A QR code of version 2, level L: 25 by 25 modules for at most 32 characters. Returns the path of its dark ones.
  function qrPath(text) {
    const SIZE = 25;
    const FORMAT = 0b111011111000100;
    const DIVISOR = [216, 194, 159, 111, 199, 94, 95, 113, 157, 193];
    const words = [0x40 | (text.length >> 4)];
    [...text].map((letter) => letter.charCodeAt(0)).reduce((before, code) => {
      words.push(((before & 15) << 4) | (code >> 4));
      return code;
    }, text.length);
    words.push((text.charCodeAt(text.length - 1) & 15) << 4);
    for (let pad = 236; words.length < 34; pad ^= 253) words.push(pad);
    const times = (a, b) => {
      let product = 0;
      for (let [left, right] = [a, b]; right; right >>= 1, left = (left << 1) ^ (left > 127 ? 285 : 0)) if (right & 1) product ^= left;
      return product;
    };
    let rest = Array(10).fill(0);
    for (const word of words) {
      const lead = word ^ rest[0];
      rest = DIVISOR.map((each, at) => (rest[at + 1] || 0) ^ times(each, lead));
    }
    const data = [...words, ...rest];

    const dark = Array.from({ length: SIZE }, () => Array(SIZE));
    const square = (middleY, middleX, reach, light) => {
      for (let y = Math.max(0, middleY - reach); y <= Math.min(SIZE - 1, middleY + reach); y += 1) {
        for (let x = Math.max(0, middleX - reach); x <= Math.min(SIZE - 1, middleX + reach); x += 1) {
          dark[y][x] = !light.includes(Math.max(Math.abs(y - middleY), Math.abs(x - middleX)));
        }
      }
    };
    for (let at = 0; at < SIZE; at += 1) dark[6][at] = dark[at][6] = at % 2 === 0;
    for (const [y, x] of [[3, 3], [3, 21], [21, 3]]) square(y, x, 4, [2, 4]);
    square(18, 18, 2, [1]);
    for (let at = 0; at < 15; at += 1) {
      const on = Boolean((FORMAT >> at) & 1);
      dark[at < 6 ? at : at < 8 ? at + 1 : SIZE - 15 + at][8] = on;
      dark[8][at < 8 ? SIZE - 1 - at : at < 9 ? 7 : 14 - at] = on;
    }
    dark[SIZE - 8][8] = true;
    let bit = 0;
    for (let right = SIZE - 1, up = true; right > 0; right -= right === 8 ? 3 : 2, up = !up) {
      for (let row = 0; row < SIZE; row += 1) {
        const y = up ? SIZE - 1 - row : row;
        for (const x of [right, right - 1]) {
          if (dark[y][x] !== undefined) continue;
          dark[y][x] = Boolean((data[bit >> 3] >> (7 - (bit & 7))) & 1) !== ((y + x) % 2 === 0);
          bit += 1;
        }
      }
    }
    return dark.flatMap((line, y) => line.map((on, x) => (on ? `M${x} ${y}L${x + 1} ${y}L${x + 1} ${y + 1}L${x} ${y + 1}Z` : ''))).join('');
  }

  function waiting() {
    let text = '';
    try { text = localStorage.getItem(OUTBOX); } catch { stores = false; }
    if (stores) try { unsent = [].concat(JSON.parse(text) ?? []); } catch { unsent = []; }
    return unsent.filter((event) => Date.now() - event?.at < OUTBOX_MS);
  }

  function keep(events) {
    unsent = events.slice(-MOST_KEPT);
    if (!stores) return;
    try {
      if (unsent.length) localStorage.setItem(OUTBOX, JSON.stringify(unsent));
      else localStorage.removeItem(OUTBOX);
    } catch { stores = false; }
  }

  // Nothing is sent, and nothing asked, while no failure waits.
  async function flush() {
    if (page || !ingest || automated || sending) return;
    sending = true;
    try {
      for (let [next] = waiting(); next; [next] = waiting()) {
        const { ok, status } = await fetch(ingest, {
          method: 'POST', keepalive: true, credentials: 'omit', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ v: 1, events: [next] }),
        });
        // The same bytes would be refused again.
        if (!ok && ![400, 413, 422].includes(status)) break;
        keep(waiting().filter(({ id }) => id !== next.id));
      }
    } catch {} finally { sending = false; }
  }

  function deviceFacts() {
    const { deviceMemory, connection, onLine, standalone } = navigator;
    const pwa = standalone === true || window.matchMedia?.('(display-mode: standalone)')?.matches === true;
    return scrub([
      `${innerWidth}x${innerHeight}`, `dpr=${Math.round((window.devicePixelRatio || 1) * 100) / 100}`, `pwa=${Number(pwa)}`,
      deviceMemory && `mem=${deviceMemory}g`, connection?.effectiveType && `conn=${connection.effectiveType}`, `online=${Number(onLine !== false)}`,
    ].filter(Boolean).join(' '), 120);
  }

  function emit(incident, found) {
    if (!ingest || automated) return;
    let device;
    try { device = deviceFacts(); } catch {}
    const event = {
      v: 1, id: newId(), at: incident.at, app: 'commons', surface: 'game', game, build: build || undefined, trace, stage: incident.stage,
      status: 'stuck', outcome: 'stuck', error_class: incident.errorClass, photo_code: incident.code,
      error_detail: found.errorDetail, stack: found.stack, failed_asset: found.failedAsset, breadcrumbs: found.breadcrumbs, device,
    };
    while (event.breadcrumbs?.length && JSON.stringify(event).length > MOST_BYTES) event.breadcrumbs.shift();
    keep([...waiting(), event]);
    void flush();
  }

  // For a child only the picture, which a grown-up can photograph. Others can also read it and copy it.
  function stamp({ code, at }) {
    const time = new Date(at).toISOString().slice(11, 16);
    const place = document.createElement('div');
    place.className = 'cozy-load-code';
    place.innerHTML = '<svg width="99" height="99" viewBox="0 0 33 33" shape-rendering="crispEdges" role="img"><path transform="translate(4 4)" fill="#1B2333"/></svg>';
    const picture = place.firstChild;
    picture.setAttribute('aria-label', `Photo code ${code}`);
    picture.firstChild.setAttribute('d', qrPath([code, `${time}Z`, build.slice(0, 7)].filter(Boolean).join(' ')));
    if (!meadow) {
      const text = document.createElement('code');
      text.textContent = [code, `${time} UTC`, build && `build ${build.slice(0, 7)}`].filter(Boolean).join(' \u00b7 ');
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.textContent = 'Copy';
      copy.setAttribute('aria-label', 'Copy photo code');
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(text.textContent);
          copy.textContent = 'Copied';
        } catch { getSelection()?.selectAllChildren(text); }
      });
      place.append(text, copy);
    }
    return place;
  }

  // One report for each stage a page fails in, and the code on the screen is always one that was reported.
  const own = quietly((errorClass, found) => {
    const stage = done ? 'play' : scriptMissing ? 'download' : current in STAGES ? current : 'warm';
    trace ||= newId();
    if (!incidents[stage]) {
      const kind = navigator.onLine === false ? 'offline' : scriptMissing && !done ? 'network' : errorClass;
      incidents[stage] = { stage, errorClass: kind, code: photoCode(stage, kind), at: Date.now() };
      quietly(emit)(incidents[stage], found);
    }
    cover.querySelector('.cozy-load-code')?.remove();
    cover.append(stamp(incidents[stage]));
  });

  // A report without its evidence is still a report.
  function report(more_, errorClass = 'game_error') {
    let found = {};
    try { found = evidence(failed); } catch {}
    if (page) tell('cozy-game-failed', { text: failed, ...more_, ...found });
    else own(errorClass, found);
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

  // Something for a child to play with while the game loads. A launcher that frames this page shows its own.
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
    else if (meadow) toyTimer = setTimeout(openToy, PLAY_MS);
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
    if (!failed) cover.querySelector('.cozy-load-code')?.remove();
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
    // A game can crash while its screen is still fading, and then the screen is needed again.
    const needed = () => !page && failed && old === host;
    setTimeout(() => { if (!needed()) screen.classList.add('is-done'); }, 220);
    setTimeout(() => { played?.destroy(); if (!needed()) old.remove(); }, 650);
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

  function fail(text, errorClass) {
    if (done || failed) return;
    failed = String(text || 'The game did not load.').slice(0, 200);
    closeToy();
    draw();
    report({ scriptMissing }, errorClass);
  }

  function crash(text, errorClass) {
    if (!done) return fail(text, errorClass);
    if (failed) return;
    failed = String(text || 'The game stopped unexpectedly.').slice(0, 200);
    if (page) return report({ scriptMissing: false, midPlay: true });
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
    report({}, errorClass);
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
    fail: (text) => crash(text),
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
  const isBenignError = (event) => [event?.message, event?.error?.message].some(
    (text) => typeof text === 'string' && /ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)/i.test(text),
  );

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
    if (event instanceof ErrorEvent && isBenignError(event)) return;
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
  let glLost = false;
  let glLostTimer = 0;
  const armGlLost = () => {
    if (!glLost || failed || document.hidden) return;
    clearTimeout(glLostTimer);
    glLostTimer = setTimeout(() => crash('Graphics stopped on this device.', 'gpu'), 3000);
  };
  document.addEventListener('webglcontextlost', () => {
    quietly(() => crumb(blame('webgl-lost')))();
    if (failed) return;
    glLost = true;
    armGlLost();
  }, true);
  document.addEventListener('webglcontextrestored', () => { glLost = false; clearTimeout(glLostTimer); fault = null; crumb('webgl-restored'); }, true);
  addEventListener('load', async () => {
    if (held || done) return;
    reached.page = 1 - START / 2;
    await frames(3);
    if (held || done) return;
    if (broken) fail(broken);
    else ready();
  });
  addEventListener('online', () => { slow = ''; crumb('online'); void flush(); });
  addEventListener('offline', () => crumb('offline'));
  document.addEventListener('visibilitychange', () => {
    crumb(document.hidden ? 'hidden' : 'visible');
    if (document.hidden) clearTimeout(glLostTimer);
    else armGlLost();
  });
  addEventListener('pagehide', () => {
    if (!held || done || failed) return;
    try { sessionStorage.setItem(KEPT, JSON.stringify({ path: location.pathname, at: shown, when: Date.now() })); } catch {}
  });
  from = kept();
  shown = from;
  bind();
  tick();
  void flush();
})();
