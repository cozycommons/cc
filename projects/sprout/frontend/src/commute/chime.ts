export type ChimeCue = "think" | "next";

export interface ChimePlayer {
  play: (cue: ChimeCue) => void;
  dispose: () => void;
}

const CUE_NOTES: Record<ChimeCue, ReadonlyArray<readonly [hz: number, delaySec: number, durationSec: number, gain: number]>> = {
  think: [[523.25, 0, 0.24, 0.055]],
  next: [
    [440, 0, 0.18, 0.045],
    [587.33, 0.08, 0.22, 0.045],
  ],
};

export function createChimePlayer(): ChimePlayer {
  let context: AudioContext | null = null;
  let disposed = false;

  const ensureContext = (): AudioContext | null => {
    if (disposed || typeof AudioContext === "undefined") return null;
    if (!context) {
      try {
        context = new AudioContext();
      } catch {
        return null;
      }
    }
    if (context.state === "suspended") {
      void context.resume().catch(() => undefined);
    }
    return context;
  };

  return {
    play(cue: ChimeCue) {
      const ctx = ensureContext();
      if (!ctx) return;
      const start = ctx.currentTime;
      for (const [hz, delay, duration, peak] of CUE_NOTES[cue]) {
        try {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = "sine";
          osc.frequency.setValueAtTime(hz, start + delay);
          gain.gain.setValueAtTime(0.0001, start + delay);
          gain.gain.linearRampToValueAtTime(peak, start + delay + 0.012);
          gain.gain.exponentialRampToValueAtTime(0.0001, start + delay + duration);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(start + delay);
          osc.stop(start + delay + duration + 0.01);
        } catch {
          // Ignore oscillator failures in restricted audio environments.
        }
      }
    },
    dispose() {
      disposed = true;
      const active = context;
      context = null;
      void active?.close().catch(() => undefined);
    },
  };
}
