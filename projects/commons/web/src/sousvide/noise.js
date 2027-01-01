// Noises need an AudioContext made on a tap, so each tap that matters wakes it.
let audio = null;
export function wakeAudio() {
  const Audio = window.AudioContext || window.webkitAudioContext;
  try { audio ??= Audio ? new Audio() : null; audio?.resume?.(); } catch { /* quiet, then */ }
}
export function boom() { // the dramatic one
  navigator.vibrate?.(400);
  if (audio?.state !== 'running') return;
  const at = audio.currentTime;
  const tone = audio.createOscillator();
  const volume = audio.createGain();
  tone.type = 'triangle';
  tone.frequency.setValueAtTime(150, at);
  tone.frequency.exponentialRampToValueAtTime(38, at + 0.5);
  volume.gain.setValueAtTime(0.7, at);
  volume.gain.exponentialRampToValueAtTime(0.001, at + 1.1);
  tone.connect(volume).connect(audio.destination);
  tone.start(at);
  tone.stop(at + 1.15);
}
export function squeak(times = 1, pitch = 520, buzz = 200) {
  navigator.vibrate?.(Array.from({ length: times * 2 - 1 }, (_, i) => (i % 2 ? 120 : buzz)));
  if (audio?.state !== 'running') return;
  for (let i = 0; i < times; i++) {
    const at = audio.currentTime + i * 0.28;
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    tone.frequency.setValueAtTime(pitch, at);
    tone.frequency.exponentialRampToValueAtTime(pitch * 2.4, at + 0.12);
    volume.gain.setValueAtTime(0.25, at);
    volume.gain.exponentialRampToValueAtTime(0.001, at + 0.22);
    tone.connect(volume).connect(audio.destination);
    tone.start(at);
    tone.stop(at + 0.24);
  }
}
