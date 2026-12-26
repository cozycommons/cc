import chaseTrack from './zoo-run.mp3';
export function gameSound() {
  let context,
    output,
    noise,
    muted = false;
  let chase = false,
    track,
    buffer;
  function music(on) {
    chase = on;
    if (!on && track) {
      track.stop();
      track = null;
    }
    if (!on || !buffer || track || !context) return;
    track = context.createBufferSource();
    track.buffer = buffer;
    track.loop = true;
    track.connect(output);
    track.start();
  }
  function unlock() {
    if (!window.AudioContext) return;
    if (!context) {
      context = new AudioContext();
      output = context.createGain();
      output.gain.value = muted ? 0 : 0.64;
      output.connect(context.destination);
      fetch(chaseTrack)
        .then((response) => response.arrayBuffer())
        .then((bytes) => context.decodeAudioData(bytes))
        .then((decoded) => {
          if (context.state === 'closed') return;
          buffer = decoded;
          music(chase);
        })
        .catch(() => {});
      noise = context.createBuffer(1, context.sampleRate, context.sampleRate);
      const samples = noise.getChannelData(0);
      for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
    }
    if (context.state === 'suspended') context.resume();
  }
  function layer(start, end, seconds, gain, delay = 0, air = false) {
    const now = context.currentTime + delay;
    const envelope = context.createGain();
    const source = air ? context.createBufferSource() : context.createOscillator();
    const filter = air ? context.createBiquadFilter() : source;
    if (air) {
      source.buffer = noise;
      filter.type = 'bandpass';
      filter.Q.value = 0.65;
      source.connect(filter);
    }
    filter.frequency.setValueAtTime(start, now);
    filter.frequency.exponentialRampToValueAtTime(end, now + seconds);
    envelope.gain.setValueAtTime(0.0001, now);
    envelope.gain.exponentialRampToValueAtTime(gain, now + 0.012);
    envelope.gain.exponentialRampToValueAtTime(0.0001, now + seconds);
    filter.connect(envelope).connect(output);
    source.start(now);
    source.stop(now + seconds);
  }
  function play(kind) {
    if (!context || muted) return;
    if (kind === 'fall') {
      layer(1850, 110, 1.36, 0.48, 0, true);
      layer(410, 64, 1.12, 0.13);
    } else if (kind === 'down') {
      layer(165, 38, 0.68, 0.34);
      layer(540, 65, 0.72, 0.4, 0.12, true);
    } else if (kind === 'lock' || kind === 'gate') {
      for (let i = 0; i < 3; i++) {
        layer(2400, 90, 0.38, 0.62, i * 0.085, true);
        layer(690 + i * 380, 430, 0.31, 0.18, 0.03 + i * 0.09);
      }
      if (kind === 'gate') for (let i = 0; i < 8; i++) layer(340 + i * 8, 410, 0.41, 0.14, i * 0.17);
    } else if (kind === 'engine') {
      for (let i = 0; i < 43; i++) {
        const rev = 55 + Math.min(1, i / 20) * 39;
        layer(rev, rev * 0.94, 0.43, 0.25, i * 0.14);
        layer(200, 80, 0.36, 0.23, i * 0.14, true);
      }
    } else if (kind === 'birds') {
      for (let i = 0; i < 5; i++) {
        layer(1500 + i * 80, 3200, 0.22, 0.08, i * 0.32);
        layer(990, 440, 0.95, 0.14, i * 0.29, true);
      }
    } else if (kind === 'step' || kind === 'charge' || kind === 'break') {
      const force = kind === 'step' ? 0.18 : 0.59;
      layer(138 + Math.random() * 25, 34, 0.29, force);
      layer(1800, 180, 0.26, force, 0.018, true);
      if (kind === 'charge') layer(330, 3200, 0.63, 0.58, 0.03, true);
      if (kind === 'break')
        for (let i = 0; i < 9; i++) layer(650 + Math.random() * 2450, 140, 0.39, 0.44, i * 0.045, true);
    } else if (kind === 'fire') {
      layer(960, 110, 0.91, 0.87, 0, true);
      layer(130, 48, 0.64, 0.29);
      for (let i = 0; i < 8; i++) layer(3400, 430, 0.33, 0.32, 0.057 * i, true);
    } else if (kind === 'jump') {
      layer(144, 490, 0.34, 0.22);
      layer(580, 3200, 0.34, 0.23, 0, true);
    } else if (kind === 'catch') {
      for (let i = 0; i < 3; i++) layer(620 - i * 75, 240, 0.16, 0.22, 0.083 * i);
    } else if (kind === 'tap') {
      layer(1270, 816, 0.12, 0.16);
    } else {
      const tones =
        kind === 'finish'
          ? [392, 494, 587, 784]
          : kind === 'ice'
            ? [1850, 2352, 2690, 3660]
            : [659, 988, 1318];
      tones.forEach((tone, i) => layer(tone, tone * 0.999, 0.54, 0.17, 0.071 * i));
      layer(5300, 1600, 0.44, 0.26, 0, true);
    }
  }
  window.addEventListener('keydown', unlock, true);
  window.addEventListener('pointerdown', unlock, true);
  return {
    play,
    music,
    mute(value) {
      muted = value;
      if (output) output.gain.value = value ? 0 : 0.64;
    },
    dispose() {
      window.removeEventListener('keydown', unlock, true);
      window.removeEventListener('pointerdown', unlock, true);
      context?.close();
    },
  };
}
