import { useCallback, useEffect, useRef, useState } from 'react';

export function useOrbitalChoirMusic() {
  const ctxRef = useRef(null);
  const gainRef = useRef(null);
  const timerRef = useRef(null);
  const [playing, setPlaying] = useState(false);

  const stop = useCallback(() => {
    clearInterval(timerRef.current);
    timerRef.current = null;
    if (gainRef.current && ctxRef.current) {
      const now = ctxRef.current.currentTime;
      gainRef.current.gain.cancelScheduledValues(now);
      gainRef.current.gain.setTargetAtTime(0.0001, now, 0.25);
    }
    setPlaying(false);
  }, []);

  const toggle = useCallback(() => {
    if (playing) {
      stop();
      return;
    }
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!ctxRef.current) {
      const ctx = new AudioCtx();
      const master = ctx.createGain();
      master.gain.value = 0.0001;
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 720;
      filter.Q.value = 1.2;
      filter.connect(master);
      master.connect(ctx.destination);

      // Dorian modal chant progression (D2-A2-D3-F3-A3 -> C3-G3 -> E3-A3)
      const chords = [
        [146.83, 220.0, 293.66, 349.23],
        [130.81, 196.0, 261.63, 329.63],
        [164.81, 220.0, 293.66, 392.0],
        [146.83, 220.0, 261.63, 329.63],
      ];
      const oscs = chords[0].map((freq, idx) => {
        const osc = ctx.createOscillator();
        osc.type = idx % 2 === 0 ? 'triangle' : 'sine';
        osc.frequency.value = freq;
        osc.detune.value = (idx - 1.5) * 4.5;
        const voiceGain = ctx.createGain();
        voiceGain.gain.value = idx === 0 ? 0.24 : 0.14;
        osc.connect(voiceGain);
        voiceGain.connect(filter);
        osc.start();
        return osc;
      });
      let step = 0;
      timerRef.current = setInterval(() => {
        step = (step + 1) % chords.length;
        const t = ctx.currentTime;
        oscs.forEach((osc, i) => osc.frequency.setTargetAtTime(chords[step][i], t, 1.1));
      }, 4800);
      ctxRef.current = ctx;
      gainRef.current = master;
    }
    if (ctxRef.current.state === 'suspended') {
      ctxRef.current.resume().catch(() => {});
    }
    const now = ctxRef.current.currentTime;
    gainRef.current.gain.cancelScheduledValues(now);
    gainRef.current.gain.setTargetAtTime(0.11, now, 0.6);
    setPlaying(true);
  }, [playing, stop]);

  useEffect(() => () => {
    clearInterval(timerRef.current);
    if (ctxRef.current) ctxRef.current.close().catch(() => {});
  }, []);

  return { playing, toggle };
}
