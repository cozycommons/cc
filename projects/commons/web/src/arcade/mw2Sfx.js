const SFX_KEY = 'arcade.mw2.sfx.v1';

let audioCtx = null;

export function isMw2SfxEnabled() {
  try {
    return localStorage.getItem(SFX_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setMw2SfxEnabled(enabled) {
  const next = Boolean(enabled);
  try {
    localStorage.setItem(SFX_KEY, next ? '1' : '0');
  } catch {
    /* private window */
  }
  return next;
}

function getContext() {
  if (typeof window === 'undefined') return null;
  const AudioCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtor) return null;
  if (!audioCtx) audioCtx = new AudioCtor();
  if (audioCtx.state === 'suspended') {
    audioCtx.resume?.().catch?.(() => {});
  }
  return audioCtx;
}

export function playTick() {
  if (!isMw2SfxEnabled()) return;
  try {
    const ctx = getContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(1420, now);
    osc.frequency.exponentialRampToValueAtTime(860, now + 0.028);
    gain.gain.setValueAtTime(0.045, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.032);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.035);
  } catch {
    /* headless or blocked autoplay */
  }
}

export function playConfirm() {
  if (!isMw2SfxEnabled()) return;
  try {
    const ctx = getContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const body = ctx.createOscillator();
    const bodyGain = ctx.createGain();
    body.type = 'sine';
    body.frequency.setValueAtTime(165, now);
    body.frequency.exponentialRampToValueAtTime(56, now + 0.12);
    bodyGain.gain.setValueAtTime(0.09, now);
    bodyGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.13);
    body.connect(bodyGain);
    bodyGain.connect(ctx.destination);
    body.start(now);
    body.stop(now + 0.14);

    const ping = ctx.createOscillator();
    const pingGain = ctx.createGain();
    ping.type = 'triangle';
    ping.frequency.setValueAtTime(640, now);
    ping.frequency.exponentialRampToValueAtTime(420, now + 0.06);
    pingGain.gain.setValueAtTime(0.035, now);
    pingGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.065);
    ping.connect(pingGain);
    pingGain.connect(ctx.destination);
    ping.start(now);
    ping.stop(now + 0.07);
  } catch {
    /* headless or blocked autoplay */
  }
}

export function playEquip() {
  if (!isMw2SfxEnabled()) return;
  try {
    const ctx = getContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const latch = ctx.createOscillator();
    const latchGain = ctx.createGain();
    latch.type = 'square';
    latch.frequency.setValueAtTime(920, now);
    latch.frequency.exponentialRampToValueAtTime(340, now + 0.025);
    latchGain.gain.setValueAtTime(0.032, now);
    latchGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.03);
    latch.connect(latchGain);
    latchGain.connect(ctx.destination);
    latch.start(now);
    latch.stop(now + 0.032);

    const bolt = ctx.createOscillator();
    const boltGain = ctx.createGain();
    bolt.type = 'sawtooth';
    bolt.frequency.setValueAtTime(280, now + 0.026);
    bolt.frequency.exponentialRampToValueAtTime(140, now + 0.078);
    boltGain.gain.setValueAtTime(0.0001, now);
    boltGain.gain.setValueAtTime(0.048, now + 0.026);
    boltGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.084);
    bolt.connect(boltGain);
    boltGain.connect(ctx.destination);
    bolt.start(now + 0.024);
    bolt.stop(now + 0.088);
  } catch {
    /* headless or blocked autoplay */
  }
}

export function playMapCycle() {
  if (!isMw2SfxEnabled()) return;
  try {
    const ctx = getContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const blip = ctx.createOscillator();
    const blipGain = ctx.createGain();
    blip.type = 'sine';
    blip.frequency.setValueAtTime(780, now);
    blip.frequency.exponentialRampToValueAtTime(1240, now + 0.045);
    blipGain.gain.setValueAtTime(0.04, now);
    blipGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.065);
    blip.connect(blipGain);
    blipGain.connect(ctx.destination);
    blip.start(now);
    blip.stop(now + 0.07);

    const echo = ctx.createOscillator();
    const echoGain = ctx.createGain();
    echo.type = 'sine';
    echo.frequency.setValueAtTime(1240, now + 0.055);
    echoGain.gain.setValueAtTime(0.0001, now);
    echoGain.gain.setValueAtTime(0.022, now + 0.055);
    echoGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.11);
    echo.connect(echoGain);
    echoGain.connect(ctx.destination);
    echo.start(now + 0.052);
    echo.stop(now + 0.115);
  } catch {
    /* headless or blocked autoplay */
  }
}

export function playPrestige() {
  if (!isMw2SfxEnabled()) return;
  try {
    const ctx = getContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, idx) => {
      const start = now + idx * 0.055;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = idx === notes.length - 1 ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(idx === notes.length - 1 ? 0.06 : 0.042, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.32);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.34);
    });
  } catch {
    /* headless or blocked autoplay */
  }
}
