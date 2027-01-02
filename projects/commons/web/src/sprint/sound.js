let audio = null;

// Browsers only allow sound that begins with a tap, so call this from the Start button.
export async function unlockSound() {
  const Audio = window.AudioContext || window.webkitAudioContext;
  if (!Audio) return false;
  // Lets iPhones play through the silent switch.
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* Not supported. */ }
  try {
    audio ??= new Audio();
    const resumed = audio.resume();
    if (window.speechSynthesis) {
      const silent = new SpeechSynthesisUtterance(' ');
      silent.volume = 0;
      speechSynthesis.speak(silent);
    }
    await Promise.race([resumed, new Promise((resolve) => { setTimeout(resolve, 1000); })]);
    return audio.state === 'running';
  } catch { return false; }
}

function beep() {
  const tone = audio.createOscillator();
  const volume = audio.createGain();
  tone.frequency.value = 660;
  volume.gain.setValueAtTime(0.5, audio.currentTime);
  volume.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.25);
  tone.connect(volume).connect(audio.destination);
  tone.start();
  tone.stop(audio.currentTime + 0.25);
}

function say(words) {
  if (!window.speechSynthesis?.getVoices().length) { beep(); return; }
  speechSynthesis.cancel();
  const line = new SpeechSynthesisUtterance(words);
  line.lang = 'en-US';
  line.rate = 0.9;
  speechSynthesis.speak(line);
}

function gun(delay) {
  const start = audio.currentTime + delay;
  const at = performance.now() + (delay + (audio.outputLatency || 0)) * 1000;
  const length = Math.round(audio.sampleRate * 0.6);
  const buffer = audio.createBuffer(1, length, audio.sampleRate);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) {
    const t = i / audio.sampleRate;
    const crack = (Math.random() * 2 - 1) * (Math.exp(-t * 45) + 0.25 * Math.exp(-t * 9));
    const thump = Math.sin(2 * Math.PI * 110 * t) * Math.exp(-t * 28);
    samples[i] = Math.tanh(2.5 * (crack + 0.6 * thump));
  }
  const shot = audio.createBufferSource();
  shot.buffer = buffer;
  shot.connect(audio.destination);
  shot.start(start);
  return { at, cancel: () => { try { shot.stop(); } catch { /* Already finished. */ } } };
}

export const sound = { say, gun, hush: () => window.speechSynthesis?.cancel() };
