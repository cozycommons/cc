const RESUME_WAIT_MS = 1_500;

export interface OpenMic {
  context: AudioContext;
  analyser: AnalyserNode;
  close: () => void;
}

export async function openMic(audio: MediaTrackConstraints | true, signal: AbortSignal): Promise<OpenMic> {
  const context = new AudioContext();
  let stream: MediaStream | null = null;
  const close = () => {
    for (const track of stream?.getTracks() ?? []) track.stop();
    void context.close();
  };
  try {
    const resumed = context.resume().catch(() => undefined);
    stream = await navigator.mediaDevices.getUserMedia({ audio });
    signal.throwIfAborted();
    await Promise.race([resumed, new Promise((resolve) => setTimeout(resolve, RESUME_WAIT_MS))]);
    signal.throwIfAborted();
    if (context.state !== "running") throw new Error("Audio needs a tap to start");
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    context.createMediaStreamSource(stream).connect(analyser);
    return { context, analyser, close };
  } catch (error) {
    close();
    throw error;
  }
}
