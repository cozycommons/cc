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
