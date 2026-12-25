import { FRAME_MS } from "./vad";

export const MIC_RATE = 16_000;
const IDLE_BUFFER_SEC = 1;
const RESUME_WAIT_MS = 1_500;

export interface MicFrame {
  time: number;
  pcm: Float32Array;
  rms: number;
}

export interface MicHandlers {
  onFrame: (frame: MicFrame) => void;
  onInterrupted: () => void;
}

type AudioSessionType = "auto" | "playback" | "play-and-record";

function setAudioSession(type: AudioSessionType): void {
  const { audioSession } = navigator as Navigator & { audioSession?: { type: AudioSessionType } };
  if (audioSession) audioSession.type = type;
}

function rmsOf(pcm: Float32Array): number {
  let energy = 0;
  for (const value of pcm) energy += value * value;
  return Math.sqrt(energy / Math.max(1, pcm.length));
}

export class MicSession {
  private frames: MicFrame[] = [];
  private keepFrom: number | null = null;
  private playing: AudioBufferSourceNode | null = null;
  private closed = false;

  private constructor(
    private readonly context: AudioContext,
    private readonly stream: MediaStream,
    private readonly node: AudioWorkletNode,
    private readonly handlers: MicHandlers,
  ) {
    node.port.onmessage = ({ data }: MessageEvent<{ time: number; pcm: Float32Array }>) => this.receive(data);
    context.onstatechange = () => {
      if (!this.closed && context.state !== "running") handlers.onInterrupted();
    };
    for (const track of stream.getAudioTracks()) {
      track.onended = () => {
        if (!this.closed) handlers.onInterrupted();
      };
    }
  }

  static async open(handlers: MicHandlers): Promise<MicSession> {
    setAudioSession("play-and-record");
    const context = new AudioContext({ latencyHint: "interactive" });
    let stream: MediaStream | null = null;
    try {
      const resumed = context.resume();
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      });
      await context.audioWorklet.addModule("/pcm-worklet.js");
      await Promise.race([resumed, new Promise((resolve) => setTimeout(resolve, RESUME_WAIT_MS))]);
      if (context.state !== "running") throw new Error("Audio needs a tap to start");
      const node = new AudioWorkletNode(context, "pcm-capture", { numberOfOutputs: 1, outputChannelCount: [1] });
      const silent = new GainNode(context, { gain: 0 });
      context.createMediaStreamSource(stream).connect(node).connect(silent).connect(context.destination);
      return new MicSession(context, stream, node, handlers);
    } catch (error) {
      stream?.getTracks().forEach((track) => track.stop());
      void context.close();
      setAudioSession("playback");
      throw error;
    }
  }

  get now(): number {
    return this.context.currentTime;
  }

  decode(audio: ArrayBuffer): Promise<AudioBuffer> {
    return this.context.decodeAudioData(audio.slice(0));
  }

  play(audio: AudioBuffer): Promise<void> {
    this.stopPlaying();
    return new Promise((resolve) => {
      const source = new AudioBufferSourceNode(this.context, { buffer: audio });
      source.connect(this.context.destination);
      source.onended = () => resolve();
      this.playing = source;
      source.start();
    });
  }

  playRecording(pcm: Float32Array): Promise<void> {
    const audio = new AudioBuffer({ length: pcm.length, sampleRate: MIC_RATE });
    audio.getChannelData(0).set(pcm);
    return this.play(audio);
  }

  stopPlaying(): void {
    this.playing?.stop();
    this.playing = null;
  }

  chime(): void {
    const start = this.context.currentTime;
    for (const [hz, delay] of [[784, 0], [1175, 0.09]]) {
      const tone = new OscillatorNode(this.context, { frequency: hz });
      const gain = new GainNode(this.context, { gain: 0 });
      gain.gain.setValueAtTime(0, start + delay);
      gain.gain.linearRampToValueAtTime(0.12, start + delay + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + delay + 0.5);
      tone.connect(gain).connect(this.context.destination);
      tone.start(start + delay);
      tone.stop(start + delay + 0.5);
    }
  }

  record(fromTime: number): MicFrame[] {
    this.keepFrom = fromTime;
    this.frames = this.frames.filter((frame) => frame.time >= fromTime);
    return [...this.frames];
  }

  finish(): Float32Array {
    const pcm = new Float32Array(this.frames.reduce((size, frame) => size + frame.pcm.length, 0));
    let offset = 0;
    for (const frame of this.frames) {
      pcm.set(frame.pcm, offset);
      offset += frame.pcm.length;
    }
    this.discard();
    return pcm;
  }

  discard(): void {
    this.keepFrom = null;
    this.frames = [];
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopPlaying();
    this.discard();
    this.node.port.onmessage = null;
    this.node.port.postMessage("close");
    this.stream.getTracks().forEach((track) => track.stop());
    void this.context.close();
    setAudioSession("playback");
  }

  private receive({ time, pcm }: { time: number; pcm: Float32Array }): void {
    if (this.closed || (this.keepFrom !== null && time < this.keepFrom)) return;
    const frame = { time, pcm, rms: rmsOf(pcm) };
    this.frames.push(frame);
    const idleFrames = (IDLE_BUFFER_SEC * 1000) / FRAME_MS;
    if (this.keepFrom === null && this.frames.length > idleFrames) this.frames.shift();
    this.handlers.onFrame(frame);
  }
}
