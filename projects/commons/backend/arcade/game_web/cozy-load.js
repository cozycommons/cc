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

  const GRASS_SVG = '<svg class="cozy-room-grass" viewBox="0 0 64 60" aria-hidden="true">'
    + '<ellipse cx="32" cy="52" rx="22" ry="5" fill="#3F9144" opacity="0.35"/>'
    + '<path fill="#48AE4E" stroke="#286431" stroke-width="3" stroke-linejoin="round" d="M14 50Q10 26 20 14q3 16 7 24Q28 16 34 8q4 15 4 28 7-14 14-20-2 16-4 34Z"/>'
    + '<path fill="#7AD668" stroke="#286431" stroke-width="2.6" stroke-linejoin="round" d="M20 50q2-14 8-22 3 10 4 22 5-12 12-18-1 10-2 18Z"/></svg>';
  const ROOM_BUDDIES = [
    ['Sparky', 'Sparky zoomed out of the tall grass!', '#FFD43B', '#5A3A1A', '#F05A4F'],
    ['Ember', 'Ember warmed up the trail!', '#F97B3D', '#7A2E14', '#FFCA3A'],
    ['Splash', 'Splash blew a happy bubble!', '#5CC2F2', '#22577A', '#E3F8FF'],
    ['Sprout', 'Sprout popped up with a wiggle!', '#7ED987', '#2B5B32', '#4FA85A'],
    ['Starry', 'Starry sang a tiny lullaby!', '#FFB5D1', '#8C3F63', '#3B89C4'],
    ['Lucky Ball', 'A shiny ball bounced out!', '#E23A3A', '#3B322B', '#FFD43B'],
  ];

  function buddySvg([name, , body, edge, cheek]) {
    if (name === 'Lucky Ball') {
      return '<svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="34" r="20" fill="#FFFDF7" stroke="#3B322B" stroke-width="3.5"/>'
        + '<path d="M12 34a20 20 0 0 1 40 0Z" fill="#E23A3A" stroke="#3B322B" stroke-width="3.5"/>'
        + '<line x1="12" y1="34" x2="52" y2="34" stroke="#3B322B" stroke-width="4"/>'
        + '<circle cx="32" cy="34" r="6.5" fill="#FFFDF7" stroke="#3B322B" stroke-width="3.5"/>'
        + '<circle cx="32" cy="34" r="2.5" fill="#FFD43B"/></svg>';
    }
    const extra = name === 'Sparky'
      ? '<path fill="#FFD43B" stroke="#5A3A1A" stroke-width="3" stroke-linejoin="round" d="M18 22 12 6l14 11M46 22 52 6 38 17"/><path fill="#3B2B23" d="M13 8l5 3-3 4zM51 8l-5 3 3 4z"/>'
      : name === 'Ember'
        ? '<path fill="#FFCA3A" stroke="#7A2E14" stroke-width="2.5" d="M51 42c6-5 6-13 1-17-1 5-4 6-6 3-3 5-1 11 5 14z"/>'
        : name === 'Sprout'
          ? '<path fill="#52B75B" stroke="#2B5B32" stroke-width="3" stroke-linejoin="round" d="M32 19c-9-1-12-9-6-13 6-1 9 5 6 13zm0 0c9-1 12-9 6-13-6-1-9 5-6 13z"/>'
          : name === 'Splash'
            ? '<circle cx="51" cy="17" r="6" fill="#E3F8FF" stroke="#3B89C4" stroke-width="2"/>'
            : '<path fill="#FFB5D1" stroke="#8C3F63" stroke-width="3" stroke-linejoin="round" d="M16 24 14 11l11 8M48 24l2-13-11 8"/>';
    return `<svg viewBox="0 0 64 64" aria-hidden="true">${extra}<circle cx="32" cy="37" r="19" fill="${body}" stroke="${edge}" stroke-width="3"/>`
      + '<circle cx="25" cy="34" r="2.8" fill="#2B211B"/><circle cx="39" cy="34" r="2.8" fill="#2B211B"/>'
      + `<circle cx="20" cy="40" r="3.4" fill="${cheek}"/><circle cx="44" cy="40" r="3.4" fill="${cheek}"/>`
      + `<path d="M27 41q5 4 10 0" fill="none" stroke="${edge}" stroke-width="2.6" stroke-linecap="round"/></svg>`;
  }

  function wireWaitingRoom() {
    const pops = cover.querySelector('.cozy-load-pops');
    if (pops) {
      cover.addEventListener('pointerdown', (event) => {
        if (failed || event.target?.closest?.('button')) return;
        const rect = cover.getBoundingClientRect();
        const dot = document.createElement('span');
        dot.className = 'cozy-load-pop';
        dot.style.left = `${event.clientX - rect.left}px`;
        dot.style.top = `${event.clientY - rect.top}px`;
        pops.append(dot);
        while (pops.children.length > 8) pops.firstChild.remove();
        setTimeout(() => dot.remove(), 600);
      });
    }
    const meadow = cover.querySelector('.cozy-room-meadow');
    if (!meadow || meadow.children.length) return;
    const score = cover.querySelector('.cozy-room-score');
    const say = cover.querySelector('.cozy-room-say');
    let found = 0;
    const delays = ['0s', '-0.5s', '-1.1s', '-1.6s'];
    delays.forEach((delay, idx) => {
      const spot = document.createElement('button');
      spot.type = 'button';
      spot.className = 'cozy-room-spot';
      spot.style.setProperty('--d', delay);
      spot.setAttribute('aria-label', `Tap tall grass ${idx + 1}`);
      spot.innerHTML = GRASS_SVG;
      let backTimer = 0;
      spot.addEventListener('click', (event) => {
        event.stopPropagation();
        const pick = ROOM_BUDDIES[found % ROOM_BUDDIES.length];
        found += 1;
        if (score) score.textContent = `★ ${found} found`;
        if (say) say.textContent = pick[1];
        spot.classList.add('is-popped');
        spot.setAttribute('aria-label', `${pick[0]} popped out`);
        spot.innerHTML = `<span class="cozy-room-burst" aria-hidden="true"></span><span class="cozy-room-buddy">${buddySvg(pick)}<span>${pick[0]}</span></span>`;
        clearTimeout(backTimer);
        backTimer = setTimeout(() => {
          spot.classList.remove('is-popped');
          spot.setAttribute('aria-label', `Tap tall grass ${idx + 1}`);
          spot.innerHTML = GRASS_SVG;
        }, 2400);
      });
      meadow.append(spot);
    });
  }

  function bind() {
    cover = host.shadowRoot.querySelector('.cozy-load');
    const find = (name) => cover.querySelector(`.cozy-load-${name}`);
    [bar, step, percent, more, again] = [find('bar'), find('step').firstElementChild, find('step').lastElementChild, find('more'), find('again')];
    again.addEventListener('click', retry);
    wireWaitingRoom();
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
    const [old, screen] = [host, cover];
    old.style.pointerEvents = 'none';
    setTimeout(() => screen.classList.add('is-done'), 220);
    setTimeout(() => old.remove(), 650);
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
    tell('cozy-game-ready');
    dispatchEvent(new Event('cozy-load-ready'));
    enter('');
    try { if (Object.keys(took).length) localStorage.setItem(TOOK, JSON.stringify(took)); } catch {}
    leave();
  }

  function fail(text) {
    if (done || failed) return;
    failed = String(text || 'The game did not load.').slice(0, 200);
    draw();
    tell('cozy-game-failed', { text: failed, scriptMissing });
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
    fail,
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
    list.getEntries().forEach(({ name }) => note(name));
    tick();
  }) : null;
  observer?.observe({ type: 'resource' });

  addEventListener('error', (event) => {
    if (done) return;
    const { target } = event;
    if (target?.tagName === 'SCRIPT') {
      if (fileOf(target.src)) {
        scriptMissing = true;
        broken = 'Part of the game did not arrive. Check your internet, then try again.';
      }
    } else if (event instanceof ErrorEvent && !broken && fileOf(event.filename)) broken = 'The game could not start on this device.';
  }, true);
  addEventListener('load', async () => {
    if (held || done) return;
    reached.page = 1 - START / 2;
    await frames(3);
    if (held || done) return;
    if (broken) fail(broken);
    else ready();
  });
  addEventListener('online', () => { slow = ''; });
  addEventListener('pagehide', () => {
    if (!held || done || failed) return;
    try { sessionStorage.setItem(KEPT, JSON.stringify({ path: location.pathname, at: shown, when: Date.now() })); } catch {}
  });
  from = kept();
  shown = from;
  bind();
  tick();
})();
