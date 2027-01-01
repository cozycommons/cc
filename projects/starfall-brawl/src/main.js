import { createMatch, stepMatch, STAGES } from './sim.js';
import { ROSTER } from './fighters.js';
import { createInput } from './input.js';
import { createRenderer } from './render.js';
import { initAudio, audioLocked, sfx, music } from './audio.js';
import { createAccount } from './account.js';

const $ = s => document.querySelector(s);
const canvas = $('#stage'), screen = $('#screen'), hud = $('#hud'), banner = $('#banner'), debugEl = $('#debug'), padsEl = $('#pads');
const view = createRenderer(canvas);
const input = createInput();
const account = createAccount($('#account'));
const STEP = 1000 / 60;
const CPU_LEVELS = [0, 3, 6, 9];
const STOCKS = [3, 2, 1, 5], TIMES = [0, 180, 300, 420];

const g = { state: 'title', match: null, cursor: [0, 1], locked: [false, false], cpu: 0, stage: 0, stocks: 0, time: 0, menuI: 0, pausedBy: 0,
  acc: 0, last: 0, overT: 0, debug: false, bannerT: 0 };
const perf = { ft: [], steps: 0, lat: [], sim: [], pending: 0, dropped: 0 };
const hudEls = [0, 1].map(i => { const p = document.querySelector(`.panel.p${i + 1}`); return { p, nm: p.querySelector('.nm'), who: p.querySelector('b'), pct: p.querySelector('.pct'), num: p.querySelector('.num'), stocks: p.querySelector('.stocks'), shown: -1, st: -1 }; });
const tags = [...document.querySelectorAll('.tag')];

const K = s => `<kbd>${s}</kbd>`;
const CONTROLS = `<div class="ctl">
  <b>ACTION</b><b>SWITCH CONTROLLER</b><b>KEYBOARD P1 / P2</b>
  <span>Move</span><span>Left stick / D-pad</span><span>${K('W')}${K('A')}${K('S')}${K('D')} / Arrows</span>
  <span>Jump</span><span>${K('X')} ${K('Y')} or flick stick up</span><span>${K('Space')} or ${K('W')} / ${K('R-Shift')} or ${K('↑')}</span>
  <span>Attack (tilt, aerial)</span><span>${K('A')}</span><span>${K('F')} / ${K('K')}</span>
  <span>Smash attack</span><span>Right stick, or flick + ${K('A')}</span><span>${K('T')} + direction / ${K('P')} + direction</span>
  <span>Special</span><span>${K('B')} + direction</span><span>${K('G')} / ${K('L')}</span>
  <span>Shield, dodge, air dodge</span><span>${K('ZL')} ${K('ZR')} + direction</span><span>${K('H')} / ${K(';')}</span>
  <span>Grab, then throw</span><span>${K('L')} ${K('R')}, then direction</span><span>${K('R')} / ${K('O')}</span>
  <span>Pause</span><span>${K('+')}</span><span>${K('Enter')}</span>
</div>`;

function show(html, cls = 'dim') { screen.className = 'on ' + cls; screen.innerHTML = html; }
function hide() { screen.className = ''; screen.innerHTML = ''; }
function setBanner(text, cls = '', frames = 50) { banner.innerHTML = text ? `<span class="${cls}">${text}</span>` : ''; g.bannerT = frames; }

function preview() {
  const m = createMatch({ chars: g.cursor, stage: g.stage });
  g.match = m; view.setMatch(m);
}

function go(state) {
  g.state = state; g.menuI = 0;
  document.body.classList.remove('final');
  hud.hidden = state !== 'fight' && state !== 'pause' && state !== 'over';
  account.showInMenu(state !== 'fight' && state !== 'pause');
  if (state === 'title') {
    preview();
    show(`<h1 class="logo">STARFALL<small>BRAWL</small></h1><div class="press">PRESS ANY BUTTON</div>
      <div class="hint">2 players · Switch Pro Controllers / Joy-Cons over Bluetooth or USB · keyboard works too</div>`);
  } else if (state === 'select') {
    g.locked = [false, false]; preview(); renderSelect(); music('menu');
  } else if (state === 'stage') { preview(); renderStage(); }
  else if (state === 'fight') { hide(); }
  else if (state === 'pause') renderPause();
  else if (state === 'results') renderResults();
}

function renderSelect() {
  const cards = ROSTER.map((c, i) => `<div class="card ${g.cursor[0] === i ? 'h1' : ''} ${g.cursor[1] === i ? 'h2' : ''}" style="--g:${c.look.glow}">
    <span class="cur c1">P1</span><span class="cur c2">${g.cpu ? 'CPU' : 'P2'}</span>
    <div class="n">${c.name}</div><div class="t">${c.title}</div><div class="b">${c.blurb}</div><div class="sp">${c.specialNames.join(' · ')}</div></div>`).join('');
  const slot = i => { const c = ROSTER[g.cursor[i]], cpu = i === 1 && g.cpu;
    return `<div class="slot p${i + 1} ${g.locked[i] || cpu ? 'ready' : ''}"><div class="who"><b>${cpu ? 'CPU LV ' + CPU_LEVELS[g.cpu] : 'P' + (i + 1)}</b></div>
      <div class="big">${c.name}</div><div class="st">${g.locked[i] ? 'READY' : cpu ? 'CPU READY' : 'CHOOSE YOUR FIGHTER'}</div></div>`; };
  show(`<div class="select"><div><h2>CHOOSE YOUR FIGHTER</h2><div class="cards">${cards}</div></div>
    <div class="slots">${slot(0)}<div class="mid">Controller ${K('A')} ready · ${K('B')} back<br>Keys: P1 ${K('F')} ready · ${K('G')} back, P2 ${K('K')} ready · ${K('L')} back<br>P2 shield (${K('ZR')} or key ${K(';')}) or key ${K('C')}: toggle CPU opponent</div>${slot(1)}</div></div>`, '');
}

function renderStage() {
  show(`<h2>CHOOSE A STAGE</h2><div class="stages">${STAGES.map((s, i) => `<div class="stg ${i === g.stage ? 'on' : ''}"><b>${s.name}</b><span>${s.sub}</span></div>`).join('')}</div>
    <div class="opts"><div>${K('↑')} Stocks <b>${STOCKS[g.stocks]}</b></div><div>${K('↓')} Time <b>${TIMES[g.time] ? TIMES[g.time] / 60 + ':00' : '∞'}</b></div></div>
    <div class="hint">Controller ${K('A')} or key ${K('F')} fight · Controller ${K('B')} or key ${K('G')} back</div>`, '');
}

const PAUSE = ['RESUME', 'CONTROLS', 'CHARACTER SELECT'];
function renderPause(controls) {
  show(`<h2>PAUSED</h2>${controls ? CONTROLS : `<div class="menu">${PAUSE.map((t, i) => `<div class="${i === g.menuI ? 'on' : ''}">${t}</div>`).join('')}</div>`}`, 'dark');
}

const RESULT = ['REMATCH', 'CHARACTER SELECT'];
function renderResults() {
  const m = g.match, w = m.over.winner, f = m.fighters;
  const who = i => (f[i].cpu ? 'CPU' : 'P' + (i + 1)) + ' ' + f[i].ch.name;
  const row = (label, fn) => `<tr><th>${label}</th><td class="a">${fn(f[0])}</td><td class="b">${fn(f[1])}</td></tr>`;
  show(`<div class="result"><div class="win" style="--c:${w < 0 ? '#fff' : w ? 'var(--p2)' : 'var(--p1)'}">${w < 0 ? 'NO CONTEST' : who(w) + '<br>WINS!'}</div>
    <table><tr><th></th><td class="a">${who(0)}</td><td class="b">${who(1)}</td></tr>${row('KOs', x => x.stats.kos)}${row('FALLS', x => x.stats.falls)}${row('SELF-DESTRUCTS', x => x.stats.sds)}${row('DAMAGE DEALT', x => Math.round(x.stats.dealt) + '%')}</table>
    <div class="menu">${RESULT.map((t, i) => `<div class="${i === g.menuI ? 'on' : ''}">${t}</div>`).join('')}</div></div>`, 'dark');
}

function startFight() {
  g.match = createMatch({ chars: g.cursor, stage: g.stage, stocks: STOCKS[g.stocks], time: TIMES[g.time], cpu: [0, CPU_LEVELS[g.cpu]], seed: (performance.now() * 1000) >>> 0 });
  view.setMatch(g.match);
  hudEls.forEach((h, i) => { const f = g.match.fighters[i]; h.nm.textContent = f.ch.name; h.who.textContent = f.cpu ? 'CPU' : 'P' + (i + 1); h.shown = -1; h.st = -1;
    tags[i].textContent = f.cpu ? 'CPU' : 'P' + (i + 1); tags[i].classList.toggle('cpu', !!f.cpu); });
  g.acc = 0; go('fight'); music('fight');
}

function menuStep(inputs) {
  const mi = input.menu(inputs), any = k => mi[0][k] || mi[1][k];
  const s = g.state;
  if (s === 'title') {
    if (inputs.some(i => i.attack || i.special || i.jump || i.start || i.shield) || any('start') || input.keys.size) { initAudio(); sfx.ok(); go('select'); }
  } else if (s === 'select') {
    let dirty = false;
    mi.forEach((e, i) => {
      if (!g.locked[i]) {
        const d = Number(e.right) - Number(e.left);
        if (d) { g.cursor[i] = (g.cursor[i] + d + ROSTER.length) % ROSTER.length; sfx.move(); dirty = true; preview(); }
        if (e.ok && !(i === 1 && g.cpu)) { g.locked[i] = true; sfx.ok(); dirty = true; }
      } else if (e.back) { g.locked[i] = false; sfx.back(); dirty = true; }
    });
    if (mi[1].alt || input.keys.has('KeyC') && !g.cHeld) { g.cpu = (g.cpu + 1) % CPU_LEVELS.length; g.locked[1] = false; sfx.move(); dirty = true; }
    g.cHeld = input.keys.has('KeyC');
    if (mi[0].esc) { go('title'); return; }
    if (g.locked[0] && (g.locked[1] || g.cpu)) { go('stage'); return; }
    if (dirty) renderSelect();
  } else if (s === 'stage') {
    const d = Number(any('right')) - Number(any('left'));
    if (d) { g.stage = (g.stage + d + STAGES.length) % STAGES.length; sfx.move(); preview(); renderStage(); }
    if (any('up')) { g.stocks = (g.stocks + 1) % STOCKS.length; sfx.move(); renderStage(); }
    if (any('down')) { g.time = (g.time + 1) % TIMES.length; sfx.move(); renderStage(); }
    if (any('ok') || any('start')) { sfx.ok(); startFight(); }
    else if (any('back') || mi[0].esc) { sfx.back(); go('select'); }
  } else if (s === 'pause') {
    const e = mi[g.pausedBy], e0 = mi[0];
    const d = Number(e.down || e0.down) - Number(e.up || e0.up);
    if (g.controls) { if (any('ok') || any('back') || any('start') || e0.esc) { g.controls = false; renderPause(); } return; }
    if (d) { g.menuI = (g.menuI + d + PAUSE.length) % PAUSE.length; sfx.move(); renderPause(); }
    if (any('start') || e0.esc || any('back') || (any('ok') && g.menuI === 0)) { sfx.back(); g.acc = 0; go('fight'); }
    else if (any('ok') && g.menuI === 1) { g.controls = true; renderPause(true); }
    else if (any('ok') && g.menuI === 2) { sfx.ok(); go('select'); }
  } else if (s === 'results') {
    const d = Number(any('down')) - Number(any('up'));
    if (d) { g.menuI = (g.menuI + d + RESULT.length) % RESULT.length; sfx.move(); renderResults(); }
    if (any('ok') || any('start')) {
      sfx.ok();
      if (g.menuI === 0) startFight();
      else go('select');
    }
    else if (any('back')) { sfx.back(); go('select'); }
  } else if (s === 'fight') {
    const i = mi.findIndex(e => e.start || e.esc);
    if (i >= 0 && g.match.countdown === 0 && !g.match.over) { g.pausedBy = i; sfx.back(); go('pause'); }
  }
}

function onEvents(m) {
  for (const e of m.events) {
    switch (e.type) {
      case 'hit': sfx.hit(e.kb, e.d); input.rumble(e.tid, Math.min(1, .25 + e.kb / 200), 80 + Math.min(220, e.kb)); if (e.final) document.body.classList.add('final'); break;
      case 'shieldhit': sfx.shield(); input.rumble(e.tid, .2, 60); break;
      case 'swing': sfx.swing(e.heavy); break;
      case 'ko': sfx.ko(); input.rumble(e.id, 1, 400); document.body.classList.remove('final'); break;
      case 'count': sfx.count(); setBanner(e.n, '', 55); break;
      case 'go': sfx.go(); setBanner('GO!', 'go', 45); break;
      case 'game': sfx.game(); setBanner(m.timed && m.time <= 0 ? 'TIME!' : 'GAME!', 'game', 150); music('off'); account.report(m); break;
      case 'land': sfx.land(e.hard); break;
      case 'shoot': sfx.shoot(e.kind); break;
      default: if (sfx[e.type]) sfx[e.type]();
    }
  }
  view.handleEvents(m);
}

function simStep() {
  const t0 = performance.now();
  const inputs = input.poll();
  if (input.stamp.t) { perf.pending = input.stamp.t; input.stamp.t = 0; }
  menuStep(inputs);
  if (g.bannerT > 0 && --g.bannerT === 0) banner.innerHTML = '';
  if (g.state === 'fight') {
    const m = g.match;
    stepMatch(m, inputs);
    onEvents(m);
    if (m.over && ++g.overT > 170) { g.overT = 0; go('results'); }
    if (!m.over) g.overT = 0;
  }
  perf.steps++;
  perf.sim.push(performance.now() - t0); if (perf.sim.length > 120) perf.sim.shift();
}

function updateHud() {
  const m = g.match;
  m.fighters.forEach((f, i) => {
    const h = hudEls[i], p = Math.floor(f.percent);
    if (p !== h.shown) {
      if (p > h.shown && h.shown >= 0) { h.pct.classList.remove('bump'); void h.pct.offsetWidth; h.pct.classList.add('bump'); }
      h.shown = p; h.num.textContent = p;
      const k = Math.min(1, p / 150);
      h.pct.style.color = `hsl(${Math.round(48 - 48 * k)} 100% ${Math.round(100 - 42 * Math.min(1, p / 60) - 10 * k)}%)`;
    }
    if (f.stocks !== h.st) { h.st = f.stocks; h.stocks.innerHTML = '<span></span>'.repeat(f.stocks); }
    const tag = tags[i], vis = f.state !== 'dead' && f.state !== 'out';
    tag.style.display = vis ? 'block' : 'none';
    if (vis) { const [x, y] = view.project(f.x, f.y + f.ch.h + .35); tag.style.left = x + 'px'; tag.style.top = Math.max(26, y) + 'px'; }
  });
  $('#timer').textContent = m.timed ? `${Math.floor(Math.ceil(m.time / 60) / 60)}:${String(Math.ceil(m.time / 60) % 60).padStart(2, '0')}` : '';
}

function frame(now) {
  requestAnimationFrame(frame);
  let dt = now - g.last; g.last = now;
  if (dt > 250) dt = STEP;
  perf.ft.push(dt); if (perf.ft.length > 240) perf.ft.shift();
  // Snap 60 Hz frames to exactly one step so vsync jitter never causes a 0- or 2-step frame.
  if (Math.abs(dt - STEP) < 1) dt = STEP;
  g.acc += dt;
  let n = 0;
  while (g.acc >= STEP - .01 && n < 4) { simStep(); g.acc -= STEP; n++; }
  if (n === 4 && g.acc > STEP) { perf.dropped += Math.floor(g.acc / STEP); g.acc = 0; }
  const fighting = g.state === 'fight' || g.state === 'pause' || g.state === 'results';
  if (fighting) updateHud(); else tags.forEach(t => (t.style.display = 'none'));
  view.draw(now / 1000, g.state === 'pause' ? 0 : Math.min(.05, dt / 1000), fighting ? 'fight' : 'menu');
  if (perf.pending && n) { perf.lat.push(performance.now() - perf.pending); if (perf.lat.length > 60) perf.lat.shift(); perf.pending = 0; }
  if (now - (g.padT || 0) > 500) { g.padT = now; const c = input.padCount;
    padsEl.innerHTML = c ? `<b>●</b> ${c} CONTROLLER${c > 1 ? 'S' : ''} CONNECTED` : 'NO CONTROLLER · PRESS A BUTTON ON IT TO CONNECT · KEYBOARD OK';
    // Browsers only unlock audio on a key press or click, never on a controller button.
    if (c && g.state !== 'title' && audioLocked()) padsEl.innerHTML += ' · CLICK OR PRESS A KEY FOR SOUND'; }
  if (g.debug && perf.steps % 15 === 0) debugEl.textContent = statsText();
}

const avg = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
function stats() {
  const ft = [...perf.ft].sort((a, b) => a - b);
  return { fps: 1000 / avg(perf.ft), frameMs: avg(perf.ft), p99: ft[Math.floor(ft.length * .99)] || 0, max: ft[ft.length - 1] || 0, simMs: avg(perf.sim), inputToRenderMs: avg(perf.lat), dropped: perf.dropped, gl: view.gl() };
}
function statsText() {
  const s = stats();
  return `${s.fps.toFixed(1)} fps  frame ${s.frameMs.toFixed(2)} ms (p99 ${s.p99.toFixed(1)})\nsim ${s.simMs.toFixed(3)} ms/step  dropped ${s.dropped}\nkey → rendered ${s.inputToRenderMs.toFixed(1)} ms\n${s.gl}`;
}

addEventListener('resize', view.resize);
addEventListener('keydown', e => { if (e.code === 'Backquote') { g.debug = !g.debug; debugEl.hidden = !g.debug; } initAudio(); });
addEventListener('pointerdown', initAudio);
addEventListener('gamepadconnected', () => { g.padT = 0; });
document.addEventListener('visibilitychange', () => { if (document.hidden && g.state === 'fight' && g.match.countdown === 0 && !g.match.over) { g.pausedBy = 0; go('pause'); } });
window.__game = { g, stats, perf, view };
go('title');
account.load();
requestAnimationFrame(t => { g.last = t; frame(t); });
