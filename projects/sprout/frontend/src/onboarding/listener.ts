import { MIC_RATE, MicSession, type MicFrame } from "../speech/mic";
import { newVad, stepVad } from "../speech/vad";
import { hasVoice } from "../speech/voice";

export interface Heard {
  /** The learner began to speak in time. */
  started: boolean;
  pcm: Float32Array;
  sampleRate: number;
}

export interface HearOptions {
  /** How long the learner has to begin. */
  startMs: number;
  mostMs: number;
  /** A pause this long ends the turn. Learners stop to think, so it is longer than in shadowing. */
  quietMs: number;
  signal: AbortSignal;
}

export interface Listener {
  hear: (options: HearOptions) => Promise<Heard>;
  close: () => void;
}

const ROOM_FRAMES = 100;

export async function openListener(): Promise<Listener> {
  let onFrame: ((frame: MicFrame) => void) | null = null;
  let fail: ((error: Error) => void) | null = null;
  let broken = false;
  const room: number[] = [];
  const session = await MicSession.open({
    onFrame: (frame) => {
      if (onFrame) return onFrame(frame);
      room.push(frame.rms);
      if (room.length > ROOM_FRAMES) room.shift();
    },
    onInterrupted: () => {
      broken = true;
      fail?.(new Error("The microphone stopped"));
    },
  });

  function hear({ startMs, mostMs, quietMs, signal }: HearOptions): Promise<Heard> {
    return new Promise<Heard>((resolve, reject) => {
      const end = () => {
        onFrame = null;
        fail = null;
        signal.removeEventListener("abort", stopped);
      };
      const stopped = () => {
        end();
        session.discard();
        reject(signal.reason);
      };
      if (signal.aborted) return reject(signal.reason);
      if (broken) return reject(new Error("The microphone stopped"));
      fail = (error) => {
        end();
        reject(error);
      };
      signal.addEventListener("abort", stopped);
      let vad = newVad(room);
      session.record(session.now);
      onFrame = ({ rms }) => {
        vad = stepVad(vad, rms, Infinity).vad;
        const { speaking, elapsedMs } = vad;
        const over = speaking ? vad.quietMs >= quietMs || elapsedMs >= startMs + mostMs : elapsedMs >= startMs;
        if (!over) return;
        end();
        const pcm = session.finish();
        resolve({ started: speaking || hasVoice(pcm), pcm, sampleRate: MIC_RATE });
      };
    });
  }

  return { hear, close: () => session.close() };
}
