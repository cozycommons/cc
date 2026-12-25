import { detectPitchHz } from "../pitch";

export async function recordPitch(ms: number, signal: AbortSignal): Promise<number[]> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const context = new AudioContext();
  try {
    await context.resume();
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    context.createMediaStreamSource(stream).connect(analyser);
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
    for (const track of stream.getTracks()) track.stop();
    await context.close();
  }
}
