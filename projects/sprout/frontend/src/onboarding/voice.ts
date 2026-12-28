import { openMic } from "../openMic";
import { detectPitchHz } from "../pitch";

export async function recordPitch(ms: number, signal: AbortSignal): Promise<number[]> {
  const { context, analyser, close } = await openMic(
    { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    signal,
  );
  try {
    const frame = new Float32Array(analyser.fftSize);
    const samples: number[] = [];
    await new Promise<void>((resolve) => {
      const started = Date.now();
      const timer = window.setInterval(() => {
        analyser.getFloatTimeDomainData(frame);
        const hz = detectPitchHz(frame, context.sampleRate);
        if (hz !== null) samples.push(hz);
        if (signal.aborted || Date.now() - started >= ms) {
          window.clearInterval(timer);
          resolve();
        }
      }, 40);
    });
    return samples;
  } finally {
    close();
  }
}
