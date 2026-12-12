// Synthesized sound effects and music. No audio files.
let ctx, master, musicGain, noiseBuf, musicTimer, step = 0, nextT = 0;

export function initAudio() {
  if (ctx) { if (ctx.state === 'suspended') ctx.resume(); return; }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  ctx = new AC({ latencyHint: 'interactive' });
  master = ctx.createDynamicsCompressor();
  const out = ctx.createGain(); out.gain.value = .55;
  master.connect(out).connect(ctx.destination);
  musicGain = ctx.createGain(); musicGain.gain.value = .16; musicGain.connect(master);
  noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
  const d = noiseBuf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
}

export const audioLocked = () => !ctx || ctx.state !== 'running';

function tone(type, f0, f1, dur, vol, when = 0, dest = master) {
  const t = ctx.currentTime + when, o = ctx.createOscillator(), g = ctx.createGain();
  o.type = type; o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
  g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(.0001, t + dur);
  o.connect(g).connect(dest); o.start(t); o.stop(t + dur + .02);
}

function noise(dur, vol, freq, q = 1, type = 'bandpass', when = 0, sweep = 0) {
  const t = ctx.currentTime + when, s = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
  s.buffer = noiseBuf; s.loop = true; f.type = type; f.frequency.setValueAtTime(freq, t); f.Q.value = q;
  if (sweep) f.frequency.exponentialRampToValueAtTime(sweep, t + dur);
  g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(.0001, t + dur);
  s.connect(f).connect(g).connect(master); s.start(t, Math.random()); s.stop(t + dur + .02);
}

export const sfx = {
  hit(kb, d) {
    const p = Math.min(1, kb / 180);
    noise(.08 + p * .2, .5 + p * .5, 1800 - p * 900, .7, 'bandpass', 0, 300);
    tone('sine', 190 - p * 70, 45, .12 + p * .28, .7 + p * .3);
    if (p > .55) { tone('sawtooth', 900, 120, .35, .25); noise(.5, .35, 5000, .5, 'highpass'); }
    else if (d < 4) tone('square', 700, 300, .04, .12);
  },
  swing(heavy) { noise(heavy ? .2 : .11, heavy ? .28 : .16, heavy ? 700 : 1500, 1.4, 'bandpass', 0, heavy ? 2400 : 3200); },
  jump() { tone('sine', 300, 620, .11, .16); },
  djump() { tone('sine', 420, 900, .13, .18); noise(.1, .08, 2500, 1); },
  land(hard) { noise(hard ? .14 : .06, hard ? .35 : .12, hard ? 220 : 400, .8, 'lowpass'); },
  dash() { noise(.09, .12, 900, .8, 'bandpass', 0, 2600); },
  shield() { tone('triangle', 900, 520, .12, .3); noise(.06, .2, 3000, 2); },
  dodge() { noise(.16, .14, 2200, 1.5, 'bandpass', 0, 600); },
  grab() { tone('square', 180, 120, .07, .22); noise(.05, .25, 900, 1); },
  ledge() { tone('triangle', 660, 880, .06, .2); },
  shoot(kind) {
    if (kind === 'orb') tone('sawtooth', 160, 420, .3, .2);
    else tone('square', kind === 'shard' ? 1500 : 880, 300, .12, .14);
  },
  charge() { tone('sawtooth', 220, 330, .16, .07); },
  counter() { tone('triangle', 1400, 2200, .22, .35); tone('triangle', 1760, 2600, .22, .2, .05); },
  break() { tone('sawtooth', 1200, 80, .6, .4); noise(.6, .5, 3000, .6, 'highpass'); },
  quake() { tone('sine', 90, 30, .45, .9); noise(.3, .5, 160, .7, 'lowpass'); },
  tech() { tone('triangle', 1200, 1600, .07, .2); },
  ko() { tone('sawtooth', 70, 700, .5, .5); noise(1.0, .7, 400, .4, 'bandpass', 0, 6000); tone('sine', 120, 30, .9, .9); },
  count() { tone('square', 520, 520, .16, .22); },
  go() { tone('square', 1040, 1040, .4, .25); tone('square', 1560, 1560, .4, .14); },
  game() { [392, 494, 587, 784].forEach((f, i) => tone('square', f, f, .5, .2, i * .09)); },
  move() { tone('square', 660, 660, .035, .1); },
  ok() { tone('square', 660, 990, .09, .16); },
  back() { tone('square', 500, 330, .09, .14); },
};

for (const k of Object.keys(sfx)) { const fn = sfx[k]; sfx[k] = (...a) => { if (ctx && ctx.state === 'running') fn(...a); }; }

// Driving minor-key loop: bass, arpeggio, hats.
const ROOTS = [57, 57, 53, 55, 57, 57, 60, 55];
const ARP = [0, 7, 12, 15, 12, 7, 19, 12];
const hz = n => 440 * 2 ** ((n - 69) / 12);
function schedule(intense) {
  if (!ctx) return;
  const spb = 60 / (intense ? 150 : 112) / 2;
  if (nextT < ctx.currentTime) nextT = ctx.currentTime + .05;
  while (nextT < ctx.currentTime + .3) {
    const w = nextT - ctx.currentTime, bar = Math.floor(step / 8) % ROOTS.length, root = ROOTS[bar], s = step % 8;
    if (s % 2 === 0) tone('sawtooth', hz(root - 24), hz(root - 24), spb * 1.7, .5, w, musicGain);
    tone('square', hz(root + ARP[s]), hz(root + ARP[s]), spb * .9, intense ? .22 : .14, w, musicGain);
    if (intense && s % 4 === 2) tone('triangle', hz(root + 24 + ARP[(s + 3) % 8]), hz(root + 24), spb * 2, .2, w, musicGain);
    if (intense || s % 2) { const t = ctx.currentTime + w, src = ctx.createBufferSource(), g = ctx.createGain(), f = ctx.createBiquadFilter();
      src.buffer = noiseBuf; f.type = 'highpass'; f.frequency.value = 7000; g.gain.setValueAtTime(.25, t); g.gain.exponentialRampToValueAtTime(.001, t + .04);
      src.connect(f).connect(g).connect(musicGain); src.start(t, Math.random()); src.stop(t + .06); }
    if (intense && s % 4 === 0) tone('sine', 150, 40, .14, 1.2, w, musicGain);
    nextT += spb; step++;
  }
}
export function music(mode) {
  clearInterval(musicTimer);
  if (!ctx || mode === 'off') return;
  step = 0; nextT = 0;
  musicTimer = setInterval(() => schedule(mode === 'fight'), 60);
}
