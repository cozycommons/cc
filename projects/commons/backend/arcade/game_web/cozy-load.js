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

  const ROOM_WORDS = [
    ['sun', '太阳', 'tàiyáng', '太陽', 'taai3 joeng4', 'Sun',
      '<svg viewBox="0 0 64 64" aria-hidden="true"><g stroke="#F59E0B" stroke-width="4" stroke-linecap="round"><line x1="32" y1="6" x2="32" y2="14"/><line x1="32" y1="50" x2="32" y2="58"/><line x1="6" y1="32" x2="14" y2="32"/><line x1="50" y1="32" x2="58" y2="32"/><line x1="13" y1="13" x2="19" y2="19"/><line x1="45" y1="45" x2="51" y2="51"/><line x1="51" y1="13" x2="45" y2="19"/><line x1="19" y1="45" x2="13" y2="51"/></g><circle cx="32" cy="32" r="14" fill="#FFD43B" stroke="#D97706" stroke-width="3"/><circle cx="27" cy="30" r="1.8" fill="#5A3A1A"/><circle cx="37" cy="30" r="1.8" fill="#5A3A1A"/><path d="M28 35q4 3.5 8 0" fill="none" stroke="#5A3A1A" stroke-width="2.2" stroke-linecap="round"/></svg>'],
    ['moon', '月亮', 'yuèliang', '月光', 'jyut6 gwong1', 'Moon',
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path fill="#FFE066" stroke="#C58B16" stroke-width="3" stroke-linejoin="round" d="M40 11a21 21 0 1 0 13 36A16 16 0 0 1 40 11Z"/><circle cx="46" cy="18" r="3" fill="#FFF3B0"/><circle cx="52" cy="28" r="2" fill="#FFF3B0"/></svg>'],
    ['star', '星星', 'xīngxing', '星星', 'sing1 sing1', 'Star',
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path fill="#FFD43B" stroke="#C58B16" stroke-width="3" stroke-linejoin="round" d="m32 8 7.5 15.2L56 25.6 44 37.3 46.8 54 32 46.2 17.2 54 20 37.3 8 25.6l16.5-2.4Z"/><circle cx="27" cy="31" r="2" fill="#5A3A1A"/><circle cx="37" cy="31" r="2" fill="#5A3A1A"/><path d="M29 36q3 2.8 6 0" fill="none" stroke="#5A3A1A" stroke-width="2.2" stroke-linecap="round"/></svg>'],
    ['flower', '花', 'huā', '花', 'faa1', 'Flower',
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M32 34v23" stroke="#3F9E4A" stroke-width="4.5" stroke-linecap="round"/><g fill="#FF7AA2" stroke="#C23A66" stroke-width="2.4"><circle cx="32" cy="16" r="8"/><circle cx="44" cy="24" r="8"/><circle cx="39" cy="36" r="8"/><circle cx="25" cy="36" r="8"/><circle cx="20" cy="24" r="8"/></g><circle cx="32" cy="27" r="7.5" fill="#FFD43B" stroke="#C58B16" stroke-width="2.4"/></svg>'],
    ['tree', '树', 'shù', '樹', 'syu6', 'Tree',
      '<svg viewBox="0 0 64 64" aria-hidden="true"><rect x="27" y="38" width="10" height="19" rx="3" fill="#9C6644" stroke="#5C3A21" stroke-width="2.8"/><circle cx="22" cy="31" r="12" fill="#4DB85E" stroke="#286B34" stroke-width="2.8"/><circle cx="42" cy="31" r="12" fill="#4DB85E" stroke="#286B34" stroke-width="2.8"/><circle cx="32" cy="21" r="14" fill="#67CE73" stroke="#286B34" stroke-width="2.8"/><circle cx="26" cy="24" r="2.8" fill="#EF4444"/><circle cx="39" cy="29" r="2.8" fill="#EF4444"/></svg>'],
    ['rocket', '火箭', 'huǒjiàn', '火箭', 'fo2 zin3', 'Rocket',
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path fill="#F97316" d="M25 46l7 12 7-12Z"/><path fill="#EF4444" stroke="#7F1D1D" stroke-width="2.6" stroke-linejoin="round" d="M20 35 11 45l11 2Z M44 35l9 10-11 2Z"/><path fill="#FFFDF7" stroke="#1E3A8A" stroke-width="3" stroke-linejoin="round" d="M32 8c9 8 13 20 12 36H20c-1-16 3-28 12-36Z"/><path fill="#EF4444" d="M32 8c4 4 7 9 9 14H23c2-5 5-10 9-14Z"/><circle cx="32" cy="30" r="6" fill="#38BDF8" stroke="#1E3A8A" stroke-width="2.5"/></svg>'],
    ['boat', '船', 'chuán', '船', 'syun4', 'Boat',
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M31 10v28" stroke="#6B4423" stroke-width="3.5" stroke-linecap="round"/><path fill="#FFFDF7" stroke="#2B5980" stroke-width="2.6" stroke-linejoin="round" d="M31 12 50 34H31Z"/><path fill="#F97316" stroke="#9A3412" stroke-width="2.6" stroke-linejoin="round" d="M31 17 16 34h15Z"/><path fill="#E2463B" stroke="#7F1D1D" stroke-width="3" stroke-linejoin="round" d="M10 38h44l-7 13H17Z"/></svg>'],
    ['fish', '鱼', 'yú', '魚', 'jyu2', 'Fish',
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path fill="#FB923C" stroke="#9A3412" stroke-width="2.8" stroke-linejoin="round" d="M46 32 58 21v22Z"/><ellipse cx="29" cy="32" rx="19" ry="13" fill="#38BDF8" stroke="#1D5E82" stroke-width="3"/><circle cx="19" cy="29" r="2.6" fill="#1E293B"/></svg>'],
    ['bird', '鸟', 'niǎo', '雀', 'zoek3', 'Bird',
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path fill="#F59E0B" stroke="#92400E" stroke-width="2.4" stroke-linejoin="round" d="M47 26l9 3-9 4Z"/><path fill="#60A5FA" stroke="#1E4E8C" stroke-width="3" d="M14 36c0-11 9-18 20-18s16 7 16 15c0 10-8 16-20 16-10 0-16-5-16-13Z"/><circle cx="40" cy="27" r="2.4" fill="#1E293B"/></svg>'],
    ['frog', '青蛙', 'qīngwā', '青蛙', 'cing1 waa1', 'Frog',
      '<svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="21" cy="22" r="8" fill="#5CC864" stroke="#266430" stroke-width="2.8"/><circle cx="43" cy="22" r="8" fill="#5CC864" stroke="#266430" stroke-width="2.8"/><circle cx="21" cy="21" r="2.5" fill="#1E293B"/><circle cx="43" cy="21" r="2.5" fill="#1E293B"/><ellipse cx="32" cy="39" rx="21" ry="15" fill="#5CC864" stroke="#266430" stroke-width="3"/><path d="M23 39q9 6 18 0" fill="none" stroke="#266430" stroke-width="2.8" stroke-linecap="round"/></svg>'],
    ['apple', '苹果', 'píngguǒ', '蘋果', 'ping4 gwo2', 'Apple',
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M32 20c0-6 2-10 5-12" fill="none" stroke="#6B4423" stroke-width="3.5" stroke-linecap="round"/><path fill="#5EC269" stroke="#2D6E35" stroke-width="2.4" d="M34 15q9-7 13 0-6 7-13 0Z"/><path fill="#EF4444" stroke="#991B1B" stroke-width="3" d="M32 22c-9-4-18 3-18 14 0 12 8 21 15 21 2 0 3-1 3-1s1 1 3 1c7 0 15-9 15-21 0-11-9-18-18-14Z"/></svg>'],
    ['train', '火车', 'huǒchē', '火車', 'fo2 ce1', 'Train',
      '<svg viewBox="0 0 64 64" aria-hidden="true"><rect x="12" y="20" width="22" height="24" rx="4" fill="#EF4444" stroke="#7F1D1D" stroke-width="2.8"/><rect x="34" y="26" width="20" height="18" rx="4" fill="#3B82F6" stroke="#1E3A8A" stroke-width="2.8"/><rect x="42" y="15" width="7" height="11" rx="2" fill="#F59E0B" stroke="#78350F" stroke-width="2.5"/><circle cx="21" cy="48" r="6" fill="#334155"/><circle cx="44" cy="48" r="6" fill="#334155"/></svg>'],
  ];

  let roomAudio = null;
  let roomRaf = 0;
  const PENTATONIC = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5];
  const SPARKS = ['#FFD43B', '#FF6B8B', '#38BDF8', '#4ADE80', '#C084FC', '#FB923C'];

  function playPop(combo, mega) {
    try {
      if (localStorage.getItem('cozy-kids-muted') === '1') return;
    } catch {}
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!roomAudio) roomAudio = new AC();
      if (roomAudio.state === 'suspended') void roomAudio.resume();
      const now = roomAudio.currentTime;
      const pop = roomAudio.createOscillator();
      const g = roomAudio.createGain();
      pop.type = 'sine';
      pop.frequency.setValueAtTime(240, now);
      pop.frequency.exponentialRampToValueAtTime(680, now + 0.055);
      g.gain.setValueAtTime(0.001, now);
      g.gain.linearRampToValueAtTime(0.11, now + 0.01);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.085);
      pop.connect(g).connect(roomAudio.destination);
      pop.start(now);
      pop.stop(now + 0.09);

      const base = PENTATONIC[Math.min(PENTATONIC.length - 1, Math.max(0, combo - 1))];
      (mega ? [base, base * 1.25, base * 1.5, base * 2] : [base]).forEach((hz, i) => {
        const start = now + 0.03 + i * 0.055;
        const osc = roomAudio.createOscillator();
        const og = roomAudio.createGain();
        osc.type = mega ? 'triangle' : 'sine';
        osc.frequency.setValueAtTime(hz, start);
        og.gain.setValueAtTime(0.001, start);
        og.gain.linearRampToValueAtTime(mega ? 0.09 : 0.065, start + 0.015);
        og.gain.exponentialRampToValueAtTime(0.001, start + (mega ? 0.28 : 0.18));
        osc.connect(og).connect(roomAudio.destination);
        osc.start(start);
        osc.stop(start + (mega ? 0.3 : 0.2));
      });
    } catch {}
  }

  function speakRoom(word, lang) {
    try {
      if (localStorage.getItem('cozy-kids-muted') === '1') return;
    } catch {}
    try {
      const synth = window.speechSynthesis;
      if (!synth || typeof SpeechSynthesisUtterance !== 'function') return;
      synth.cancel();
      const utter = new SpeechSynthesisUtterance(word);
      utter.lang = lang === 'yue' ? 'zh-HK' : lang === 'en' ? 'en-US' : 'zh-CN';
      utter.rate = 0.92;
      synth.speak(utter);
    } catch {}
  }

  function wireWaitingRoom() {
    if (roomRaf) { cancelAnimationFrame(roomRaf); roomRaf = 0; }
    const pops = cover.querySelector('.cozy-load-pops');
    if (pops) {
      cover.addEventListener('pointerdown', (event) => {
        if (failed || event.target?.closest?.('button,.cozy-stage')) return;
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
    const stage = cover.querySelector('.cozy-stage');
    const field = cover.querySelector('.cozy-stage-field');
    if (!stage || !field || field.children.length) return;

    const langs = ['zh', 'yue', 'en'];
    const badge = { zh: '中', yue: '粵', en: 'EN' };
    let lang = 'zh';
    try { const s = localStorage.getItem('peekaboo-lang'); if (langs.includes(s)) lang = s; } catch {}

    let score = 0;
    let combo = 0;
    let bonusIdx = 0;
    let popCount = 0;
    let lastPopAt = 0;
    let nextToy = 1;
    let nextId = 1;
    const scoreEl = cover.querySelector('.cozy-room-score');
    const comboEl = cover.querySelector('.cozy-stage-combo');
    const langBtn = cover.querySelector('.cozy-room-lang');
    const bonusBtn = cover.querySelector('.cozy-stage-bonus');
    const bonusArt = cover.querySelector('.cozy-stage-bonus-art');

    const infoOf = (entry) => (lang === 'yue'
      ? { id: entry[0], primary: entry[3], sub: entry[4], en: entry[5], svg: entry[6] }
      : lang === 'en'
        ? { id: entry[0], primary: entry[5], sub: entry[1], en: '', svg: entry[6] }
        : { id: entry[0], primary: entry[1], sub: entry[2], en: entry[5], svg: entry[6] });

    const bubbles = [];

    function syncHud() {
      const target = ROOM_WORDS[bonusIdx % ROOM_WORDS.length];
      const info = infoOf(target);
      if (bonusArt) bonusArt.innerHTML = info.svg;
      if (bonusBtn) bonusBtn.setAttribute('aria-label', `Bonus ${info.primary} (+3)`);
      if (langBtn) langBtn.textContent = badge[lang];
      bubbles.forEach((b) => {
        const bInfo = infoOf(b.toy);
        b.el.classList.toggle('is-target', b.toy[0] === target[0]);
        b.el.setAttribute('aria-label', `Pop ${bInfo.primary} (${b.toy[5]})`);
      });
    }

    const initPos = [[18, 36], [52, 42], [82, 34], [24, 68], [62, 66], [42, 82]];

    function spawnBubble(toyIndex, slot, opts = {}) {
      const toy = ROOM_WORDS[toyIndex % ROOM_WORDS.length];
      const info = infoOf(toy);
      const golden = Boolean(opts.golden);
      const size = golden ? 74 : (62 + ((slot * 4) % 12));
      const preset = initPos[slot % initPos.length];
      const b = {
        id: nextId++,
        toy,
        x: opts.x ?? preset[0],
        y: opts.y ?? preset[1],
        vx: (slot % 2 === 0 ? 1 : -1) * (4.5 + (slot % 3) * 1.8),
        vy: -(7.2 + (slot % 4) * 2.0),
        phase: slot * 1.35,
        golden,
        el: document.createElement('button'),
      };
      b.el.type = 'button';
      b.el.className = `cozy-bubble${golden ? ' is-golden' : ''}${toy[0] === ROOM_WORDS[bonusIdx % ROOM_WORDS.length][0] ? ' is-target' : ''}`;
      b.el.style.setProperty('--bs', `${size}px`);
      b.el.style.left = `${b.x}%`;
      b.el.style.top = `${b.y}%`;
      b.el.setAttribute('aria-label', `Pop ${info.primary} (${toy[5]})`);
      b.el.innerHTML = `<span class="cozy-bubble-shine" aria-hidden="true"></span><span class="cozy-bubble-toy">${info.svg}</span>`;
      b.el.addEventListener('click', (event) => {
        event.stopPropagation();
        popBubble(b);
      });
      field.append(b.el);
      bubbles.push(b);
      return b;
    }

    function popBubble(b) {
      const idx = bubbles.indexOf(b);
      if (idx === -1) return;
      bubbles.splice(idx, 1);
      b.el.remove();

      const now = performance.now();
      combo = now - lastPopAt < 2400 ? Math.min(8, combo + 1) : 1;
      lastPopAt = now;
      popCount += 1;

      const target = ROOM_WORDS[bonusIdx % ROOM_WORDS.length];
      const isBonus = b.golden || b.toy[0] === target[0];
      const points = isBonus ? 3 : 1;
      const prevScore = score;
      score += points;

      if (scoreEl) {
        scoreEl.textContent = `★ ${score}`;
        scoreEl.classList.remove('is-pop');
        void scoreEl.offsetWidth;
        scoreEl.classList.add('is-pop');
      }
      if (comboEl) {
        comboEl.hidden = combo < 2;
        comboEl.textContent = `×${combo}`;
      }
      if (isBonus || Math.floor(score / 5) > Math.floor(prevScore / 5)) {
        stage.classList.add('is-mega');
        setTimeout(() => stage.classList.remove('is-mega'), 750);
      }

      const info = infoOf(b.toy);
      playPop(combo, isBonus);
      speakRoom(info.primary, lang);

      // Pop ring + particles + leaping toy + points
      const fx = document.createElement('div');
      fx.className = `cozy-burst${isBonus ? ' is-mega' : ''}`;
      fx.style.left = `${b.x}%`;
      fx.style.top = `${b.y}%`;
      fx.innerHTML = `<span class="cozy-burst-ring"></span><span class="cozy-burst-toy">${info.svg}</span><span class="cozy-burst-pts">+${points}</span>`
        + SPARKS.map((col, i) => `<i style="--a:${i * 60}deg;--c:${col}"></i>`).join('');
      field.append(fx);

      // Words SECOND: crisp floating badge rising gently from the pop
      const wp = document.createElement('div');
      wp.className = `cozy-wordpop${isBonus ? ' is-mega' : ''}`;
      wp.style.left = `${Math.min(76, Math.max(24, b.x))}%`;
      wp.style.top = `${Math.max(32, b.y - 4)}%`;
      wp.innerHTML = `<strong>${info.primary}</strong><span>${info.sub}</span>`;
      field.append(wp);

      setTimeout(() => { fx.remove(); wp.remove(); }, 1350);

      if (b.toy[0] === target[0]) {
        bonusIdx = (bonusIdx + 1 + (popCount % 3)) % ROOM_WORDS.length;
      }
      const nextTarget = ROOM_WORDS[bonusIdx % ROOM_WORDS.length];
      const hasTarget = bubbles.some((item) => item.toy[0] === nextTarget[0]);
      const pick = hasTarget ? (nextToy++) % ROOM_WORDS.length : bonusIdx;
      spawnBubble(pick, popCount, {
        x: 14 + ((popCount * 23) % 72),
        y: 88,
        golden: popCount % 5 === 0,
      });
      syncHud();
    }

    // Tap empty sky to blow a new bubble right under the child's finger
    stage.addEventListener('pointerdown', (event) => {
      event.stopPropagation();
      if (event.target?.closest?.('button')) return;
      const rect = stage.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = Math.min(88, Math.max(12, ((event.clientX - rect.left) / rect.width) * 100));
      const y = Math.min(86, Math.max(24, ((event.clientY - rect.top) / rect.height) * 100));
      if (bubbles.length >= 7) {
        const old = bubbles.shift();
        old?.el.remove();
      }
      spawnBubble((nextToy++) % ROOM_WORDS.length, popCount + 1, { x, y });
      playPop(1, false);
    });

    if (bonusBtn) {
      bonusBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        speakRoom(infoOf(ROOM_WORDS[bonusIdx % ROOM_WORDS.length]).primary, lang);
      });
    }
    if (langBtn) {
      langBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        lang = langs[(langs.indexOf(lang) + 1) % langs.length];
        try { localStorage.setItem('peekaboo-lang', lang); } catch {}
        syncHud();
      });
    }

    for (let i = 0; i < 6; i += 1) spawnBubble(i * 2, i, { golden: i === 5 });
    syncHud();

    const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reduced) {
      let prev = performance.now();
      const loop = (now) => {
        if (done) { roomRaf = 0; return; }
        const dt = Math.min(0.05, Math.max(0.004, (now - prev) / 1000));
        prev = now;
        for (const b of bubbles) {
          b.phase += dt * 2.1;
          b.x += (b.vx + Math.sin(b.phase) * 5.2) * dt;
          b.y += b.vy * dt;
          if (b.x < 10) { b.x = 10; b.vx = Math.abs(b.vx); }
          if (b.x > 90) { b.x = 90; b.vx = -Math.abs(b.vx); }
          if (b.y < 24) {
            b.y = 94;
            b.x = 14 + ((b.id * 29 + Math.round(now / 17)) % 72);
          }
          b.el.style.left = `${b.x}%`;
          b.el.style.top = `${b.y}%`;
        }
        roomRaf = requestAnimationFrame(loop);
      };
      roomRaf = requestAnimationFrame(loop);
    }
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
