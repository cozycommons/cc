import { useCallback, useEffect, useRef, useState } from "react";
import { speechApi } from "../clients/speech";
import { stopSpeaking } from "../speech";
import { MicSession, type MicFrame } from "../speech/mic";
import { newVad, stepVad } from "../speech/vad";
import { hasVoice } from "../speech/voice";

const ROOM_FRAMES = 15;
const REMEMBERED_FRAMES = 100;
const METER_FULL = 0.12;
/** A tenth of a second has to be this loud. One knock on the table is not a voice. */
const PEAK_FRAMES = 5;

const loudest = (levels: readonly number[]) => Math.min(1, ([...levels].sort((a, b) => b - a)[PEAK_FRAMES - 1] ?? 0) / METER_FULL);

export type Heard =
  | { kind: "heard"; pcm: Float32Array; /** The loudest moment, as a level from 0 to 1. */ peak: number; /** The same for the quietest turn before this one. */ before: number | null }
  /** The microphone was open and nobody spoke. */
  | { kind: "silent" }
  /** There is no microphone, or the learner said no. */
  | { kind: "blocked" }
  /** The learner moved on, or the page went to the background. */
  | { kind: "stopped" };

export interface Ear {
  listening: boolean;
  /** The device is still deciding whether to hand over a microphone. Nothing is being heard yet. */
  opening: boolean;
  /** True once a microphone was asked for and could not be had. */
  blocked: boolean;
  /** Whether Sprout's speech service can listen too. Null until it has answered. */
  online: boolean | null;
  /** Opens the microphone if it has to, then waits for one thing to be said. Has to start from a tap. */
  listen: (maxMs: number, meter?: HTMLElement | null) => Promise<Heard>;
  stop: () => void;
}

/** One microphone for a whole story, on Sprout's own microphone and voice detector. */
export function useEar(): Ear {
  const [listening, setListening] = useState(false);
  const [opening, setOpening] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [online, setOnline] = useState<boolean | null>(null);
  const mic = useRef<MicSession | null>(null);
  const onFrame = useRef<(frame: MicFrame) => void>(() => {});
  const settle = useRef<((heard: Heard) => void) | null>(null);
  const gone = useRef(false);
  /** What the room sounds like between turns, so that a turn can start at once. */
  const room = useRef<number[]>([]);
  const quietest = useRef<number | null>(null);

  const end = useCallback((heard: Heard) => {
    onFrame.current = ({ rms }) => {
      room.current.push(rms);
      if (room.current.length > REMEMBERED_FRAMES) room.current.shift();
    };
    mic.current?.discard();
    settle.current?.(heard);
    settle.current = null;
    if (!gone.current) setListening(false);
  }, []);

  const close = useCallback(() => {
    end({ kind: "stopped" });
    mic.current?.close();
    mic.current = null;
  }, [end]);

  useEffect(() => {
    gone.current = false;
    speechApi.status().then(
      (status) => { if (!gone.current) setOnline(status.online); },
      () => { if (!gone.current) setOnline(false); },
    );
    const onHidden = () => {
      if (document.visibilityState === "hidden") close();
    };
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      gone.current = true;
      document.removeEventListener("visibilitychange", onHidden);
      close();
    };
  }, [close]);

  const listen = useCallback(
    async (maxMs: number, meter?: HTMLElement | null): Promise<Heard> => {
      end({ kind: "stopped" });
      stopSpeaking();
      setListening(true);
      const waiting = new Promise<Heard>((resolve) => { settle.current = resolve; });
      const mine = settle.current;
      if (!mic.current) {
        setOpening(true);
        try {
          const session = await MicSession.open({ onFrame: (frame) => onFrame.current(frame), onInterrupted: close });
          if (!gone.current) setOpening(false);
          if (gone.current || settle.current !== mine) {
            session.close();
            return waiting;
          }
          mic.current = session;
        } catch {
          if (!gone.current) setOpening(false);
          if (settle.current === mine) {
            if (!gone.current) setBlocked(true);
            end({ kind: "blocked" });
          }
          return waiting;
        }
      }
      const session = mic.current;
      const levels: number[] = [];
      let vad = newVad(room.current);
      session.record(session.now);
      onFrame.current = ({ rms }) => {
        if (room.current.length < ROOM_FRAMES) {
          room.current.push(rms);
          vad = newVad(room.current);
          levels.push(rms);
          return;
        }
        levels.push(rms);
        meter?.style.setProperty("--level", Math.min(1, Math.sqrt(rms / METER_FULL)).toFixed(3));
        const step = stepVad(vad, rms, maxMs);
        vad = step.vad;
        if (step.result !== "ended" && step.result !== "not_heard") return;
        const pcm = session.finish();
        if (step.result === "not_heard" && !hasVoice(pcm)) return end({ kind: "silent" });
        const peak = loudest(levels);
        end({ kind: "heard", pcm, peak, before: quietest.current });
        quietest.current = Math.min(peak, quietest.current ?? peak);
      };
      return waiting;
    },
    [close, end],
  );

  const stop = useCallback(() => end({ kind: "stopped" }), [end]);
  return { listening, opening, blocked, online, listen, stop };
}
