import { draw, preload } from './cinema.js';
import { lengthMs, profile, rank } from './taste.js';
import * as sound from './sound.js';
import launch from './library.json';
import { identity, mountAccount } from './account.js';

const $ = selector => document.querySelector(selector);
const stage = $('#stage');
const progress = $('#progress');
const note = $('#note');
const promptHint = note.placeholder;
const noNewFilms = 'New shorts are paused. Enjoy the launch library.';
const panels = [...stage.querySelectorAll('canvas')];
const records = new Map();
const history = [];
const shareId = new URLSearchParams(location.search).get('clip');
let tab = 'feed', queue = [], cursor = 0, collection = [], position = 0;
let elapsed = 0, watched = 0, lastFrame = 0, paused = false, muted = true;
let connected = false, account = null, canGenerate = false, pending = 0, manual = false, animation, gesture;
let toastTimer, framesReady, seenSinceBatch = 0;
let nextAttempt = 0, failures = 0;
// Goes up when the account changes. Work that began before that belongs to someone else.
let epoch = 0;

function toast(text, ms = 2500) {
  clearTimeout(toastTimer);
  $('#toast').textContent = text;
  $('#toast').hidden = false;
  toastTimer = setTimeout(() => $('#toast').hidden = true, ms);
}

// An answer for an earlier account never settles, so no caller can mix it into this one.
async function request(body) {
  const asked = epoch;
  let data, error;
  try {
    data = await send(body);
  } catch (reason) {
    error = reason;
  }
  if (asked === epoch && error?.status === 409) switchAccount();
  if (asked !== epoch) return new Promise(() => {});
  if (error) throw error;
  return data;
}

async function send(body) {
  const response = await fetch('/api/feed' + (body ? '' : '?clip=' + encodeURIComponent(shareId || '')), body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Loop-Account': account ?? 'anonymous' },
    body: JSON.stringify(body), keepalive: body.kind !== 'generate'
  } : { signal: AbortSignal.timeout(11000) });
  if (!response.ok) throw Object.assign(Error('Feed unavailable'), { status: response.status });
  return response.json();
}

function current(offset = 0) {
  return tab === 'feed' ? queue[cursor + offset] : collection[position + offset];
}

function track(film, ms) {
  film.watched = Math.max(film.watched || 0, Math.round(ms));
  const index = history.findIndex(f => f.id === film.id);
  if (index !== -1) history.splice(index, 1);
  history.unshift(film);
  history.length = Math.min(history.length, 80);
  if (connected) request({ kind: 'watch', id: film.id, value: film.watched }).catch(() => {});
}

function order() {
  const weights = profile(history.map(film => ({ film, ...film })));
  const rest = queue.splice(cursor + 2);
  queue.push(...rank(rest, weights));
}

function reserveSize() {
  return queue.slice(cursor + 1).filter(f => f.watched == null).length;
}

// Ask again after 16 seconds, then 32, up to about 17 minutes, so an outage isn't met with constant requests.
function backOff() {
  failures = Math.min(failures + 1, 7);
  nextAttempt = Date.now() + 8000 * 2 ** failures;
}

async function generate(message) {
  if (!connected || !canGenerate) return;
  if (!message) {
    const remaining = reserveSize();
    if (manual || pending >= (remaining < 58 ? 3 : 1) || Date.now() < nextAttempt) return;
    pending++;
    nextAttempt = Date.now() + 8000;
  } else {
    manual = true;
    $('form button').disabled = true;
    note.placeholder = 'Making your short · Keep scrolling';
    toast('Astra is directing your short…', 5500);
  }
  try {
    const result = await request({ kind: 'generate', note: message });
    if (result.unavailable) canGenerate = false;
    if (result.busy || result.delayed) backOff();
    else failures = 0;
    if (result.films.length) {
      const batch = result.films;
      for (const film of batch) records.set(film.id, film);
      if (message) {
        queue.splice(cursor + 1, 0, ...batch);
        toast('Made for you · Up next');
      } else {
        queue.splice(cursor + 2, 0, ...batch);
        seenSinceBatch = 0;
      }
      prepare();
    } else if (message && result.unavailable) {
      toast(noNewFilms);
    } else if (message && result.busy) {
      if (!note.value) note.value = message;
      toast('Astra is busy. Try sending that again later.');
    } else if (message) {
      toast('Preference saved for the next batch');
    }
  } catch {
    backOff();
    if (message) {
      if (!note.value) note.value = message;
      toast('Couldn’t make clips. Try again.');
    }
  } finally {
    if (message) {
      manual = false;
      $('form button').disabled = false;
      note.placeholder = promptHint;
    } else pending--;
  }
}

function extend() {
  if (queue.length - cursor > 4) return;
  const exclude = new Set(queue.slice(Math.max(0, cursor - 8)).map(f => f.id));
  const backup = [...records.values()].filter(f => f.world && !exclude.has(f.id));
  queue.push(...rank(backup.slice(-100), profile(history.map(film => ({ film, ...film })))));
}

function prepare() {
  framesReady = [false, false, false];
  for (let offset = -1; offset <= 3; offset++) {
    const film = current(offset);
    if (film) preload(film);
  }
}

function refreshButtons() {
  const film = current();
  for (const [kind, counter, label] of [['liked','likes','Like'], ['saved','saves','Save']]) {
    const button = $('#' + kind);
    button.setAttribute('aria-pressed', !!film?.[kind]);
    button.setAttribute('aria-label', film?.[kind] ? 'Undo ' + label : label);
    button.querySelector('span').textContent = film?.[counter] || label;
  }
  $('#prev').disabled = !current(-1);
  $('#next').disabled = !current(1);
}

function show() {
  sound.silence();
  elapsed = watched = lastFrame = 0;
  paused = false;
  $('#pause').hidden = true;
  stage.style.transform = '';
  extend();
  const film = current();
  refreshButtons();
  for (const selector of ['#meta', '#progress', '#rail', '#stage']) $(selector).hidden = !film;
  $('#empty').hidden = !!film;
  if (!film) {
    $('#empty h2').textContent = 'No ' + tab + ' videos yet';
    $('#empty p').textContent = tab === 'liked' ? 'Tap the heart on a short to see it here.' : 'Tap the bookmark to keep a short here.';
    $('#empty use').setAttribute('href', tab === 'liked' ? '#heart' : '#bookmark');
    return;
  }
  progress.max = lengthMs(film)-1;
  $('#title').textContent = film.title;
  $('#track').textContent = (film.format || 'Original sound') + ' · ' + film.track;
  $('#avatar').src = film.world ? '/loop.svg' : '/art/' + film.shots[0][2] + '.webp';
  $('.aura').style.backgroundImage = film.world ? 'url(/world/brick.jpg)' : 'url(/art/' + film.shots[0][1] + '.webp)';
  prepare();
  render();
}

function render() {
  const film = current();
  if (!film) return false;
  for (const i of [0, 2]) {
    const neighbor = current(i - 1);
    if (!framesReady[i] && neighbor) framesReady[i] = draw(panels[i], neighbor, 0);
  }
  progress.value = elapsed;
  progress.style.setProperty('--played', elapsed * 100 / lengthMs(film) + '%');
  return draw(panels[1], film, elapsed);
}

function tick(time) {
  const delta = lastFrame ? Math.min(time - lastFrame, 150) : 0;
  lastFrame = time;
  const playing = !paused && !document.hidden && !animation && !gesture && current();
  if (playing && render()) {
    if (!muted) sound.play(current(), elapsed);
    const duration = lengthMs(current());
    elapsed = (elapsed + delta) % duration;
    watched = Math.min(2 * duration, watched + delta);
  } else if (playing) sound.silence();
  requestAnimationFrame(tick);
}

function navigate(direction, drag = 0) {
  if (animation || !current()) return;
  if (!current(direction)) direction = 0;
  sound.silence();
  animation = stage.animate([
    { transform: 'translateY(' + drag + 'px)' },
    { transform: 'translateY(' + (-direction * 100) + '%)' }
  ], { duration: 215, easing: 'cubic-bezier(.2,.72,.24,1)' });
  animation.onfinish = () => {
    animation = null;
    stage.style.transform = '';
    if (!direction) return;
    track(current(), watched);
    if (tab === 'feed') {
      cursor += direction;
      if (cursor > 100) {
        queue.splice(0, 50);
        cursor -= 50;
      }
      if (direction > 0) {
        seenSinceBatch++;
        if (seenSinceBatch % 4 === 0) order();
        if (seenSinceBatch >= 6 || reserveSize() < 62) generate();
      }
    } else position += direction;
    show();
  };
}

function switchTab(next) {
  if (animation || tab === next || !queue.length) return;
  if (current()) track(current(), watched);
  tab = next;
  collection = [...records.values()].filter(f => f[tab]);
  position = 0;
  for (const button of document.querySelectorAll('[data-tab]')) {
    button.setAttribute('aria-pressed', button.dataset.tab === tab);
  }
  show();
}

async function toggle(kind, force = false) {
  const film = current();
  const button = $('#' + kind);
  if (!film || (force && film[kind]) || button.disabled) return;
  const value = !film[kind];
  const count = kind === 'liked' ? 'likes' : 'saves';
  const update = next => {
    film[kind] = next;
    film[count] = Math.max(0, (film[count] || 0) + (next ? 1 : -1));
    refreshButtons();
  };
  update(value);
  button.disabled = true;
  try {
    if (!connected) throw Error();
    await request({ kind, value, id: film.id });
    if (value && kind === 'saved') toast('Added to Saved', 1300);
    if (!value && tab === kind && current() === film) {
      collection.splice(position, 1);
      position = Math.max(0, Math.min(position, collection.length - 1));
      show();
    }
  } catch {
    update(!value);
    toast('Couldn’t sync. Please retry.');
  } finally {
    button.disabled = false;
  }
}

function pause() {
  if (!current()) return;
  paused = !paused;
  $('#pause').hidden = !paused;
  sound.silence();
}

let tapTimer;
stage.onclick = event => {
  if (event.detail === 0) pause();
};
stage.onkeydown = event => {
  if (event.key === 'Enter' && !event.repeat) pause();
};
stage.onpointerdown = event => {
  if (animation || !current() || !event.isPrimary || event.button !== 0) return;
  stage.setPointerCapture(event.pointerId);
  gesture = { y: event.clientY, time: performance.now() };
};
stage.onpointermove = event => {
  if (!gesture || !event.isPrimary) return;
  const dy = event.clientY - gesture.y;
  if (Math.abs(dy) > 5) {
    const offset = current(-Math.sign(dy)) ? dy : dy * .12;
    stage.style.transform = 'translateY(' + offset + 'px)';
  }
};
stage.onpointercancel = () => {
  gesture = null;
  stage.style.transform = '';
};
stage.onpointerup = event => {
  if (!gesture || !event.isPrimary) return;
  const dy = event.clientY - gesture.y;
  const fast = performance.now() - gesture.time < 270;
  gesture = null;
  if (Math.abs(dy) > 7) {
    clearTimeout(tapTimer);
    tapTimer = null;
    navigate(Math.abs(dy) > (fast ? 26 : 70) ? -Math.sign(dy) : 0, dy);
  } else if (tapTimer) {
    stage.style.transform = '';
    clearTimeout(tapTimer);
    tapTimer = null;
    toggle('liked', true);
    $('#burst').animate([{ opacity: 0, scale: '.4' }, { opacity: 1, scale: '1.25' }, { opacity: 0, scale: '1' }], 660);
  } else {
    stage.style.transform = '';
    tapTimer = setTimeout(() => { tapTimer = null; pause(); }, 230);
  }
};

let wheelAt = 0;
window.addEventListener('wheel', event => {
  if (event.ctrlKey || Math.abs(event.deltaY) < 4 || event.target === note) return;
  const now = performance.now();
  if (now - wheelAt > 260) navigate(Math.sign(event.deltaY));
  wheelAt = now;
});
window.addEventListener('keydown', event => {
  if (event.target === note || event.target === progress) return;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    navigate(event.key === 'ArrowDown' ? 1 : -1);
  } else if (event.code === 'Space' && !event.target.closest('button')) {
    event.preventDefault();
    pause();
  }
});
for (const button of document.querySelectorAll('nav [data-tab]')) button.onclick = () => switchTab(button.dataset.tab);
$('#prev').onclick = () => navigate(-1);
$('#next').onclick = () => navigate(1);
$('#empty button').onclick = () => switchTab('feed');
$('#liked').onclick = () => toggle('liked');
$('#saved').onclick = () => toggle('saved');
$('#shareButton').onclick = async () => {
  if (!current()) return;
  const url = location.origin + '/?clip=' + encodeURIComponent(current().id);
  try {
    if (navigator.share) await navigator.share({ title: current().title, url });
    else {
      await navigator.clipboard.writeText(url);
      toast('Video link copied');
    }
  } catch (error) {
    if (error.name !== 'AbortError') toast('Couldn’t share video');
  }
};
$('#volume').onclick = () => {
  muted = !muted;
  if (muted) sound.silence();
  else sound.enable();
  $('#volume use').setAttribute('href', muted ? '#mute' : '#sound');
  $('#volume').setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
};
progress.oninput = () => {
  elapsed = Number(progress.value);
  sound.silence();
  render();
};
$('form').onsubmit = event => {
  event.preventDefault();
  const message = note.value.trim();
  if (manual || !message) return;
  if (!connected) return toast('Offline — reconnect to steer your feed');
  if (!canGenerate) return toast(noNewFilms);
  switchTab('feed');
  note.blur();
  note.value = '';
  generate(message);
};

new ResizeObserver(() => {
  const rect = $('#viewport').getBoundingClientRect();
  for (const panel of panels) {
    panel.width = 810;
    panel.height = Math.round(810 * rect.height / rect.width);
  }
  if (current()) { prepare(); render(); }
}).observe($('#viewport'));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    sound.silence();
    if (current() && watched) track(current(), watched);
  }
  lastFrame = 0;
  if (!document.hidden) recheck();
});
// The back button can bring back a page kept from before a sign-in or sign-out.
window.addEventListener('pageshow', event => {
  if (event.persisted) recheck();
});

async function recheck() {
  const asked = epoch;
  const health = await identity();
  if (!health || asked !== epoch) return;
  if (connected && health.user_id !== account) switchAccount();
  else showAccount(health);
}

function switchAccount() {
  epoch++;
  sound.silence();
  animation?.cancel();
  animation = gesture = null;
  clearTimeout(tapTimer);
  tapTimer = null;
  connected = canGenerate = manual = false;
  account = null;
  pending = failures = nextAttempt = seenSinceBatch = 0;
  records.clear();
  history.length = 0;
  queue = [];
  collection = [];
  cursor = position = elapsed = watched = 0;
  tab = 'feed';
  for (const button of document.querySelectorAll('[data-tab]')) button.setAttribute('aria-pressed', button.dataset.tab === tab);
  for (const button of document.querySelectorAll('#liked, #saved, form button')) button.disabled = false;
  for (const selector of ['#meta', '#progress', '#rail', '#stage', '#empty', '#account']) $(selector).hidden = true;
  note.value = '';
  note.placeholder = promptHint;
  toast('Account changed · Loading your feed…', 10000);
  load();
}

async function load() {
  const asked = epoch;
  identity().then(health => { if (asked === epoch) showAccount(health); });
  const loading = setTimeout(() => { if (asked === epoch) toast('Loading your feed…', 10000); }, 750);
  let data;
  // Films carry the viewer's likes and views, so each account starts from its own copies.
  const library = launch.map(film => ({ ...film }));
  try {
    data = await request();
    connected = true;
    account = data.account;
    canGenerate = data.generation;
    $('#toast').hidden = true;
  } catch {
    data = { feed: library, previous: [], shared: library.find(f => f.id === shareId) };
    toast('Offline · Reload to reconnect');
  }
  clearTimeout(loading);
  for (const film of [...data.previous, ...data.feed]) records.set(film.id, film);
  history.push(...data.previous.slice(0,80));
  queue = data.feed;
  if (!queue.length) queue = data.previous.filter(f => f.world);
  if (!queue.length) queue = library;
  for (const film of queue) records.set(film.id,film);
  if (data.shared) {
    records.set(data.shared.id, data.shared);
    queue = [data.shared, ...queue.filter(f => f.id !== data.shared.id)];
  }
  const low = queue.length < 63;
  show();
  if (low && connected) generate();
}

const showAccount = mountAccount($('#account'), switchAccount);
preload(launch[0]);
load();
setInterval(() => {
  if (!document.hidden && tab === 'feed' && queue.length && reserveSize() < 62) generate();
}, 10000);
requestAnimationFrame(tick);
