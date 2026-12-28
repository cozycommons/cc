const MAX_VOICES = 16;
const NOTE_REST_MS = 70;
const SCALE = [523.25, 587.33, 659.25, 783.99, 880, 1046.5, 1174.66];

let context = null;
let master = null;
let muted = false;
let noise = null;
let voices = [];
let quietTimer = 0;
const lastPlayed = new Map();

function audio() {
  if (muted) return null;
  if (!context) {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) return null;
    context = new Context();
    master = context.createGain();
    master.gain.value = 0.5;
    const limiter = context.createDynamicsCompressor();
    limiter.threshold.value = -12;
    limiter.ratio.value = 8;
    master.connect(limiter).connect(context.destination);
    noise = context.createBuffer(1, context.sampleRate, context.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < data.length; i += 1) data[i] = Math.random() * 2 - 1;
  }
  clearTimeout(quietTimer);
  if (context.state !== 'running') void context.resume().catch(() => {});
  return context;
}

export function playInSilentMode(on) {
  if (navigator.audioSession) navigator.audioSession.type = on ? 'playback' : 'auto';
}

export function unlockKidsSound() {
  audio();
}

export function setKidsMuted(next) {
  muted = next;
  if (next) quietKidsSound();
}

// `tail` lets the sound of the tap that opened a game finish.
export function quietKidsSound(tail = 0) {
  clearTimeout(quietTimer);
  if (tail) {
    quietTimer = setTimeout(quietKidsSound, tail);
    return;
  }
  if (context?.state === 'running') void context.suspend().catch(() => {});
}

// Small hands tap fast: the same sound waits its turn, and only so many tones ever play at once.
function rested(name, rest) {
  const now = performance.now();
  if (now - (lastPlayed.get(name) ?? -Infinity) < rest) return false;
  lastPlayed.set(name, now);
  return true;
}

function claimVoice(ctx, until) {
  voices = voices.filter((end) => end > ctx.currentTime);
  if (voices.length >= MAX_VOICES) return false;
  voices.push(until);
  return true;
}

function envelope(ctx, at, dur, peak, attack = 0.012) {
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(peak, at + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  gain.connect(master);
  return gain;
}

function glide(param, at, dur, values) {
  param.setValueAtTime(values[0], at);
  values.slice(1).forEach((value, i) => param.linearRampToValueAtTime(value, at + dur * (i + 1) / (values.length - 1)));
}

function tone(pitches, {type = 'sine', delay = 0, dur = 0.3, peak = 0.3, attack, filter, q = 1, wobble} = {}) {
  const ctx = audio();
  if (!ctx) return;
  const at = ctx.currentTime + delay;
  if (!claimVoice(ctx, at + dur)) return;
  const osc = ctx.createOscillator();
  osc.type = type;
  glide(osc.frequency, at, dur, pitches);
  let node = osc;
  if (filter) {
    const biquad = ctx.createBiquadFilter();
    biquad.type = q > 1 ? 'bandpass' : 'lowpass';
    biquad.Q.value = q;
    glide(biquad.frequency, at, dur, filter);
    node.connect(biquad);
    node = biquad;
  }
  if (wobble) {
    const shake = ctx.createGain();
    const lfo = ctx.createOscillator();
    const depth = ctx.createGain();
    shake.gain.value = 0.55;
    depth.gain.value = 0.45;
    lfo.frequency.value = wobble;
    lfo.connect(depth).connect(shake.gain);
    lfo.start(at);
    lfo.stop(at + dur);
    node.connect(shake);
    node = shake;
  }
  node.connect(envelope(ctx, at, dur, peak, attack));
  osc.start(at);
  osc.stop(at + dur + 0.02);
}

function hiss({delay = 0, dur = 0.4, peak = 0.2, filter = [1200, 600], attack = 0.03} = {}) {
  const ctx = audio();
  if (!ctx) return;
  const at = ctx.currentTime + delay;
  if (!claimVoice(ctx, at + dur)) return;
  const source = ctx.createBufferSource();
  source.buffer = noise;
  source.loop = true;
  const biquad = ctx.createBiquadFilter();
  biquad.type = 'bandpass';
  biquad.Q.value = 0.8;
  glide(biquad.frequency, at, dur, filter);
  source.connect(biquad).connect(envelope(ctx, at, dur, peak, attack));
  source.start(at);
  source.stop(at + dur + 0.02);
}

function note(step, delay = 0) {
  const pitch = SCALE[((step % SCALE.length) + SCALE.length) % SCALE.length];
  tone([pitch, pitch], {type: 'triangle', dur: 0.7, peak: 0.3, delay});
  tone([pitch * 2, pitch * 2], {dur: 0.35, peak: 0.08, delay});
}

export function playNote(step) {
  if (!muted && rested(`note-${step}`, NOTE_REST_MS)) note(step);
}

const SOUNDS = {
  pop: () => tone([420, 980], {dur: 0.11, peak: 0.24}),
  cow: () => tone([165, 178, 150, 118], {type: 'sawtooth', dur: 1.05, peak: 0.5, attack: 0.12, filter: [320, 780, 620, 300]}),
  pig: () => [0, 0.2].forEach((delay) => tone([190, 330, 170], {type: 'sawtooth', dur: 0.17, peak: 0.6, filter: [700, 1300, 700], q: 2.5, wobble: 42, delay})),
  bear: () => tone([118, 132, 96], {type: 'sawtooth', dur: 0.75, peak: 0.6, attack: 0.08, filter: [420, 560, 300], wobble: 24}),
  cat: () => tone([470, 690, 640, 400], {type: 'sawtooth', dur: 0.62, peak: 0.5, attack: 0.05, filter: [900, 1900, 1500, 800], q: 2.5}),
  bunny: () => [0, 0.13].forEach((delay) => tone([900, 1500, 1200], {dur: 0.1, peak: 0.22, delay})),
  duck: () => [0, 0.19].forEach((delay) => tone([300, 245], {type: 'sawtooth', dur: 0.15, peak: 0.75, filter: [1250, 950], q: 3, delay})),
  frog: () => [0, 0.21].forEach((delay, i) => tone([150 + i * 40, 215 + i * 50], {type: 'square', dur: 0.17, peak: 0.4, filter: [650, 1100], q: 2, wobble: 38, delay})),
  toot: () => [0, 0.28].forEach((delay, i) => [440, 554.4].forEach((pitch) => tone([pitch, pitch], {type: 'square', dur: i ? 0.5 : 0.2, peak: 0.16, attack: 0.03, filter: [1500, 1300], delay}))),
  rain: () => hiss({dur: 2.4, peak: 0.13, filter: [2600, 3200, 2400], attack: 0.3}),
  splash: () => {
    hiss({dur: 0.4, peak: 0.28, filter: [900, 2200, 700]});
    [0.06, 0.16, 0.25].forEach((delay, i) => tone([500 + i * 140, 950 + i * 160], {dur: 0.09, peak: 0.16, delay}));
  },
  rainbow: () => [0, 1, 2, 3, 4, 5].forEach((step) => note(step, step * 0.09)),
  day: () => [0, 2, 4].forEach((step, i) => note(step, i * 0.12)),
  night: () => [4, 2, 0].forEach((step, i) => note(step, i * 0.2)),
  open: () => [0, 2, 5].forEach((step, i) => note(step, i * 0.08)),
};

// How long each sound rests before it may start again.
const RESTS = {
  pop: 70, cow: 700, pig: 300, bear: 500, cat: 450, bunny: 200, duck: 280, frog: 300, toot: 600,
  rain: 2400, splash: 350, rainbow: 900, day: 400, night: 600, open: 400,
};

export const KIDS_SOUNDS = Object.fromEntries(Object.entries(SOUNDS).map(([name, play]) => [name, () => {
  if (!muted && rested(name, RESTS[name])) play();
}]));
