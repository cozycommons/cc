import { useCallback, useEffect, useReducer, useRef, useState, type RefObject } from "react";
import type { SpeechTarget, ToneCoachResult } from "../../../src/contracts/speech.ts";
import type { UserPrefs } from "../../../src/contracts/words.ts";
import { graphApi } from "../clients/graph";
import { speechApi } from "../clients/speech";
import type { ShadowRequest } from "../shell";
import { playPhraseAudio, speakPhrase, stopSpeaking } from "../speech";
import { AbReplayController, zeroPcm, type AbReplayState } from "./abReplay";
import { checkTurn } from "./checkTurn";
import { loadLineAudio } from "./lineAudio";
import { captureFrom, longestTurnMs, loopReducer, newLoop, nextTimer, type LoopState } from "./machine";
import { MIC_RATE, MicSession, type MicFrame } from "./mic";
import { timedSpans } from "./spans";
import { newVad, stepVad, type VadState } from "./vad";

const MS_PER_SYLLABLE = 280;
const VOICE_LIMIT_MS = 4_000;
const METER_FULL = 0.12;

let micWorked = false;

export interface SpeechLoop {
  state: LoopState;
  online: boolean | null;
  sent: boolean;
  opening: boolean;
  nativeMs: number;
  hasActorAudio: boolean;
  abReplay: AbReplayState;
  start: () => void;
  stopSpeaking: () => void;
  again: () => void;
  hold: () => void;
  cannotSpeak: () => void;
  playLine: () => void;
  playActorThenMe: () => void;
  playMe: () => void;
  reveal: () => void;
}

async function recordTurn({ nodeIds = [], onProgress }: ShadowRequest, passed: boolean): Promise<void> {
  if (nodeIds.length === 0) return;
  await Promise.allSettled(nodeIds.map((id) => graphApi.event(id, passed ? "spoken" : "exposed")));
  onProgress?.();
}

export function useSpeechLoop(
  request: ShadowRequest,
  prefs: UserPrefs,
  canSpeak: boolean,
  meter: RefObject<HTMLElement | null>,
  onDone: () => void,
): SpeechLoop {
  const [state, dispatch] = useReducer(loopReducer, request.recall ?? false, newLoop);
  const [online, setOnline] = useState<boolean | null>(null);
  const [sent, setSent] = useState(true);
  const [opening, setOpening] = useState(false);
  const [hasActorAudio, setHasActorAudio] = useState(false);
  const [abReplay, setAbReplay] = useState<AbReplayState>({ phase: "idle", mode: null, hasTake: false });
  const { phase, turnId } = state;
  const prompted = !request.recall || state.revealed;
  const deviceVoice = request.deviceVoice ?? true;
  const nativeMs = request.audio?.durationMs ?? request.syllables.length * MS_PER_SYLLABLE;

  const mic = useRef<MicSession | null>(null);
  const ab = useRef<AbReplayController | null>(null);
  const life = useRef(new AbortController());
  const audio = useRef<Promise<ArrayBuffer | null>>(Promise.resolve(null));
  const promptEnd = useRef<number | null>(null);
  const vad = useRef<VadState>(newVad());
  const recorded = useRef<Float32Array>(new Float32Array());
  const onFrame = useRef<(frame: MicFrame) => void>(() => {});
  const latest = useRef({ prefs, online, onResult: request.onResult, onDone });
  useEffect(() => {
    latest.current = { prefs, online, onResult: request.onResult, onDone };
  });

  const closeMic = useCallback(() => {
    mic.current?.close();
    mic.current = null;
  }, []);

  const loseMic = useCallback(() => {
    closeMic();
    dispatch({ type: "hold" });
    dispatch({ type: "interrupted" });
  }, [closeMic]);

  const start = useCallback(() => {
    const { signal } = life.current;
    ab.current?.clearTake();
    closeMic();
    stopSpeaking();
    setOpening(true);
    MicSession.open({
      onFrame: (frame) => onFrame.current(frame),
      onInterrupted: loseMic,
    })
      .then((session) => {
        if (signal.aborted) return session.close();
        micWorked = true;
        mic.current = session;
        dispatch({ type: "ready", turnId: crypto.randomUUID() });
      })
      .catch(() => {
        if (!signal.aborted) dispatch({ type: "blocked" });
      })
      .finally(() => {
        if (!signal.aborted) setOpening(false);
      });
  }, [closeMic, loseMic]);

  useEffect(() => {
    const controller = new AbortController();
    life.current = controller;
    const replay = new AbReplayController({ onStateChange: setAbReplay });
    ab.current = replay;
    setAbReplay(replay.state);
    setHasActorAudio(false);
    const loaded = request.audio ? loadLineAudio(request.audio.ref, controller.signal) : Promise.resolve(null);
    audio.current = loaded;
    void loaded.then((file) => {
      if (!controller.signal.aborted) setHasActorAudio(file !== null);
    });
    if (micWorked && canSpeak) start();
    return () => {
      controller.abort();
      replay.dispose();
      if (ab.current === replay) ab.current = null;
      closeMic();
      stopSpeaking();
    };
  }, [request, canSpeak, start, closeMic]);

  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === "hidden" && mic.current) loseMic();
    };
    document.addEventListener("visibilitychange", onHidden);
    return () => document.removeEventListener("visibilitychange", onHidden);
  }, [loseMic]);

  useEffect(() => {
    if (phase !== "prime" && phase !== "listen") return;
    let stale = false;
    speechApi.status().then(
      (status) => { if (!stale) setOnline(status.online); },
      () => { if (!stale) setOnline(false); },
    );
    return () => { stale = true; };
  }, [phase, turnId]);

  useEffect(() => {
    const session = mic.current;
    if (phase !== "listen" || !session || !turnId) return;
    let stale = false;
    ab.current?.clearTake();
    session.discard();
    const play = async () => {
      if (!prompted) {
        promptEnd.current = null;
        dispatch({ type: "promptEnded", turnId });
        return;
      }
      const file = await audio.current;
      const buffer = file && (await session.decode(file).catch(() => null));
      if (stale) return;
      if (buffer) await session.play(buffer);
      else if (deviceVoice) {
        await Promise.race([
          speakPhrase(request.text, request.lane),
          new Promise((resolve) => setTimeout(resolve, nativeMs + VOICE_LIMIT_MS)),
        ]);
      }
      if (stale) return;
      promptEnd.current = session.now;
      dispatch({ type: "promptEnded", turnId });
    };
    void play();
    return () => {
      stale = true;
      session.stopPlaying();
      stopSpeaking();
    };
  }, [phase, turnId, request, nativeMs, prompted, deviceVoice]);

  useEffect(() => {
    const session = mic.current;
    if (!session || !turnId) return;
    if (phase === "arm") {
      vad.current = newVad();
      const room: number[] = [];
      onFrame.current = ({ rms }) => {
        room.push(rms);
        vad.current = newVad(room);
      };
    }
    if (phase === "speak") {
      const maxMs = longestTurnMs(nativeMs);
      let over = false;
      const hear = ({ rms }: MicFrame) => {
        if (over) return;
        meter.current?.style.setProperty("--level", Math.min(1, Math.sqrt(rms / METER_FULL)).toFixed(3));
        const step = stepVad(vad.current, rms, maxMs);
        vad.current = step.vad;
        if (step.result !== "ended" && step.result !== "not_heard") return;
        over = true;
        recorded.current = session.finish();
        dispatch({ type: step.result === "ended" ? "spoke" : "notHeard", turnId });
      };
      session.record(captureFrom(session.now, promptEnd.current)).forEach(hear);
      onFrame.current = hear;
    }
    return () => { onFrame.current = () => {}; };
  }, [phase, turnId, nativeMs, meter]);

  useEffect(() => {
    if (phase !== "checking" || !turnId) return;
    const controller = new AbortController();
    const { lane, text, syllables, f0 } = request;
    const { prefs: now, online: coachOnline } = latest.current;
    const target: SpeechTarget = {
      turnId,
      lane,
      text,
      syllables: syllables.map(({ char, reading, tone, asrOk }) => ({ char, reading, tone, asrOk })),
      strictness: now.strictness,
      heritageTolerance: now.heritage_tolerance,
      sampleRate: MIC_RATE,
    };
    setSent(coachOnline !== false);
    const pcm = recorded.current;
    recorded.current = new Float32Array();
    checkTurn({ target, pcm, nativeF0: f0, nativeSpans: timedSpans(syllables), voice: now.voice_ref, signal: controller.signal }, coachOnline !== false).then(
      (outcome) => {
        if (controller.signal.aborted) {
          zeroPcm(pcm);
          return;
        }
        if (!outcome) {
          zeroPcm(pcm);
          ab.current?.clearTake();
          return dispatch({ type: "notHeard", turnId });
        }
        ab.current?.setTake(pcm, MIC_RATE);
        zeroPcm(pcm);
        setOnline(outcome.result.mode === "full");
        dispatch({ type: "scored", turnId, outcome });
        if (outcome.passed) mic.current?.chime();
        latest.current.onResult?.(outcome.result satisfies ToneCoachResult, outcome.passed);
        void recordTurn(request, outcome.passed);
      },
      () => {
        zeroPcm(pcm);
        ab.current?.clearTake();
        if (!controller.signal.aborted) dispatch({ type: "notHeard", turnId });
      },
    );
    return () => {
      controller.abort();
      zeroPcm(pcm);
    };
  }, [phase, turnId, request]);

  useEffect(() => {
    const timed = nextTimer(state);
    if (!timed) return;
    const timer = setTimeout(() => {
      if (timed.next === "advance") dispatch({ type: "advance" });
      else if (timed.next === "again") {
        dispatch(mic.current ? { type: "again", turnId: crypto.randomUUID() } : { type: "interrupted" });
      }
      else if (state.turnId) dispatch({ type: "armed", turnId: state.turnId });
    }, timed.afterMs);
    return () => clearTimeout(timer);
  }, [state]);

  useEffect(() => {
    if (phase === "quiet") {
      ab.current?.clearTake();
      closeMic();
    }
    if (phase === "done") {
      ab.current?.clearTake();
      latest.current.onDone();
    }
  }, [phase, closeMic]);

  const playActorThenMe = useCallback(() => {
    const replay = ab.current;
    if (!replay) return;
    dispatch({ type: "hold" });
    mic.current?.stopPlaying();
    stopSpeaking();
    if (replay.state.phase !== "idle" && replay.state.mode === "ab") {
      replay.stop();
      return;
    }
    void audio.current.then((file) => {
      if (life.current.signal.aborted || ab.current !== replay) return;
      void replay.playActorThenMe(file);
    });
  }, []);

  const playMe = useCallback(() => {
    const replay = ab.current;
    if (!replay) return;
    dispatch({ type: "hold" });
    mic.current?.stopPlaying();
    stopSpeaking();
    if (replay.state.phase === "me" && replay.state.mode === "me") {
      replay.stop();
      return;
    }
    void replay.playMe();
  }, []);

  const playLine = useCallback(() => {
    void audio.current.then((file) => {
      if (life.current.signal.aborted) return;
      if (!file && !deviceVoice) return;
      const url = file ? URL.createObjectURL(new Blob([file], { type: "audio/mp4" })) : undefined;
      void playPhraseAudio(url, request.text, request.lane, 1).finally(() => {
        if (url) URL.revokeObjectURL(url);
      });
    });
  }, [request, deviceVoice]);

  return {
    state,
    online,
    sent,
    opening,
    nativeMs,
    hasActorAudio,
    abReplay,
    start,
    stopSpeaking: () => {
      if (phase !== "speak" || !turnId || !mic.current) return;
      const spoke = vad.current.speaking;
      recorded.current = mic.current.finish();
      dispatch({ type: spoke ? "spoke" : "notHeard", turnId });
    },
    again: () => {
      ab.current?.clearTake();
      if (mic.current) dispatch({ type: "again", turnId: crypto.randomUUID() });
      else start();
    },
    hold: () => dispatch({ type: "hold" }),
    cannotSpeak: () => {
      ab.current?.clearTake();
      dispatch({ type: "cannotSpeak" });
    },
    playLine,
    playActorThenMe,
    playMe,
    reveal: () => dispatch({ type: "reveal" }),
  };
}
