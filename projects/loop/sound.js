import { lengthMs, shotMs, voiceAt } from './taste.js';
let context, sources = [], lastBeat, active;
const voices = new Map();
const scales = {
  suspense: [48, 55, 60, 62, 51, 58, 55, 50],
  ambient: [60, 67, 74, 64, 57, 69, 72, 64],
  hyperpop: [72, 79, 76, 83, 79, 81, 76, 79],
  disco: [60, 64, 67, 72, 69, 67, 64, 62],
  phonk: [57, 64, 69, 70, 57, 69, 65, 64],
  lofi: [55, 59, 62, 66, 57, 60, 64, 67]
};

export function enable() {
  context ??= new AudioContext();
  context.resume();
}

export function silence() {
  for (const source of sources) source.stop();
  sources = [];
  if (active && !active.narrated) window.speechSynthesis?.cancel();
  active = lastBeat = null;
}

function tone(hz, type, volume, length, slide = 1) {
  const osc = context.createOscillator();
  const gain = context.createGain();
  const t = context.currentTime;
  osc.type = type;
  osc.frequency.setValueAtTime(hz,t);
  osc.frequency.exponentialRampToValueAtTime(hz * slide, t + length);
  gain.gain.setValueAtTime(0, t);
  gain.gain.linearRampToValueAtTime(volume, t + .009);
  gain.gain.exponentialRampToValueAtTime(.0001, t + length);
  osc.connect(gain).connect(context.destination);
  osc.start(t);
  osc.stop(t + length);
}

// A launch film has one recording that runs its whole length. A new film has one MP3 per shot, back to back.
function decode(film, data) {
  const lengths = film.voiceBytes || [data.byteLength];
  let end = 0;
  return Promise.all(lengths.map(length => {
    const line = data.slice(end, end += length);
    return context.decodeAudioData(line).catch(() => null);
  }));
}

// When to start one recording, and how far in. A line too long for its shot speeds up so it can't run into the next.
export function cue(film, line, seconds, elapsed) {
  const starts = film.voiceBytes ? line * shotMs(film) : 0;
  const rate = film.voiceBytes ? Math.max(1, seconds * 1000 / shotMs(film))
    : film.world ? seconds * 1000 / lengthMs(film) : 1;
  const late = (elapsed - starts) / 1000;
  if (late < 0) return { delay: -late, offset: 0, rate };
  return late * rate < seconds ? { delay: 0, offset: late * rate, rate } : null;
}

function narrate(film, elapsed) {
  if (film.world ? !film.narrated : film.personal) return;
  if (!voices.has(film.id)) {
    const audio = fetch(film.personal ? '/api/feed?voice=' + film.id : '/voices/' + film.id + '.mp3').then(r => r.arrayBuffer())
      .then(data => decode(film, data)).catch(() => []);
    if (voices.size >= 6) voices.delete(voices.keys().next().value);
    voices.set(film.id, audio);
  }
  const start = context.currentTime;
  const playing = sources;
  voices.get(film.id).then(lines => {
    if (sources !== playing) return;
    const now = elapsed + (context.currentTime - start) * 1000;
    lines.forEach((buffer, line) => {
      const at = buffer && cue(film, line, buffer.duration, now);
      if (!at) return;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.playbackRate.value = at.rate;
      source.start(context.currentTime + at.delay, at.offset);
      playing.push(source);
    });
  });
}

export function play(film, elapsed) {
  if (!context) return;
  const beat = Math.floor(elapsed / 250);
  if (active !== film || beat < lastBeat) {
    silence();
    active = film;
    narrate(film, elapsed);
  }
  if (lastBeat === beat) return;
  const beats = shotMs(film) / 250;
  const newShot = lastBeat === null || Math.floor(lastBeat / beats) !== Math.floor(beat / beats);
  lastBeat = beat;
  const midi = scales[film.track][beat % 8];
  const freq = 440 * 2 ** ((midi - 69) / 12);
  if (beat % 2 === 0) tone(136, 'sine', .19, .22, .25);
  if (beat % 4 === 2) tone(1850, 'triangle', .036, .06, .34);
  tone(freq, film.track === 'phonk' ? 'square' : 'triangle', film.track === 'phonk' ? .018 : .065, .33);
  if (newShot) {
    tone(freq * .6, 'sine', .08, .14, 3.5);
    if (film.personal && !film.narrated && window.speechSynthesis) {
      const shot = Math.floor(beat / beats);
      const line = new SpeechSynthesisUtterance(film.shots[shot][0]);
      line.lang = 'en-US';
      const index = ['ash','sage','coral','verse','onyx','nova','shimmer','ballad'].indexOf(voiceAt(film,shot));
      const voices = speechSynthesis.getVoices().filter(v => v.lang.startsWith('en'));
      if (index >= 0 && voices.length) line.voice = voices[index % voices.length];
      line.pitch = 1 + (index % 4 - 1) * .11;
      line.rate = 1.22;
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(line);
    }
  }
}
