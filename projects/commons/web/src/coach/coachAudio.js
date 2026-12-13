/**
 * Lightweight directional WebAudio synthesizer for 3D Fight Study playback.
 * Uses StereoPannerNode relative to the listener's yaw so gunshots, flash pops,
 * and kills cue left/right spatial awareness with zero external audio files.
 */
export function createDirectionalAudio() {
  let ctx = null;
  let muted = false;

  function ensureContext() {
    if (muted || typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!ctx) ctx = new AudioCtx();
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    return ctx;
  }

  function stereoPan(listenerPosCm, listenerYawDeg, sourcePosCm) {
    if (!listenerPosCm || !sourcePosCm) return 0;
    const dx = sourcePosCm[0] - listenerPosCm[0];
    const dy = sourcePosCm[1] - listenerPosCm[1];
    const dist = Math.hypot(dx, dy);
    if (dist < 40) return 0;
    const yawRad = (listenerYawDeg * Math.PI) / 180;
    // Right vector in Unreal XY plane (+X forward at yaw=0, +Y right)
    const rx = -Math.sin(yawRad);
    const ry = Math.cos(yawRad);
    const dotRight = (dx * rx + dy * ry) / dist;
    return Math.max(-0.95, Math.min(0.95, dotRight));
  }

  function distanceGain(listenerPosCm, sourcePosCm) {
    if (!listenerPosCm || !sourcePosCm) return 0.12;
    const distM = Math.hypot(sourcePosCm[0] - listenerPosCm[0], sourcePosCm[1] - listenerPosCm[1]) / 100;
    return Math.max(0.03, Math.min(0.18, 0.18 / (1 + distM * 0.08)));
  }

  function playTone({ freq, endFreq, duration, type = 'triangle', pan = 0, gain = 0.12 }) {
    const audio = ensureContext();
    if (!audio) return;
    const now = audio.currentTime;
    const osc = audio.createOscillator();
    const amp = audio.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq) osc.frequency.exponentialRampToValueAtTime(endFreq, now + duration);
    amp.gain.setValueAtTime(gain, now);
    amp.gain.exponentialRampToValueAtTime(0.0008, now + duration);

    if (typeof audio.createStereoPanner === 'function') {
      const panner = audio.createStereoPanner();
      panner.pan.setValueAtTime(pan, now);
      osc.connect(amp);
      amp.connect(panner);
      panner.connect(audio.destination);
    } else {
      osc.connect(amp);
      amp.connect(audio.destination);
    }
    osc.start(now);
    osc.stop(now + duration + 0.01);
  }

  return {
    setMuted(nextMuted) {
      muted = Boolean(nextMuted);
    },
    playShot(listenerPos, listenerYaw, sourcePos) {
      playTone({
        freq: 360,
        endFreq: 95,
        duration: 0.065,
        type: 'sawtooth',
        pan: stereoPan(listenerPos, listenerYaw, sourcePos),
        gain: distanceGain(listenerPos, sourcePos),
      });
    },
    playFlashPop(listenerPos, listenerYaw, sourcePos) {
      playTone({
        freq: 1450,
        endFreq: 420,
        duration: 0.16,
        type: 'sine',
        pan: stereoPan(listenerPos, listenerYaw, sourcePos),
        gain: Math.min(0.2, distanceGain(listenerPos, sourcePos) * 1.25),
      });
    },
    playKill(isHeadshot) {
      playTone({
        freq: isHeadshot ? 1120 : 760,
        endFreq: isHeadshot ? 1480 : 640,
        duration: 0.12,
        type: 'triangle',
        pan: 0,
        gain: 0.14,
      });
    },
    dispose() {
      if (ctx) {
        ctx.close().catch(() => {});
        ctx = null;
      }
    },
  };
}
