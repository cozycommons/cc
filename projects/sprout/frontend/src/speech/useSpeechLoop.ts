import { useCallback, useEffect, useReducer, useRef, useState, type RefObject } from "react";
import type { SpeechTarget, ToneCoachResult } from "../../../src/contracts/speech.ts";
import type { UserPrefs } from "../../../src/contracts/words.ts";
import { graphApi } from "../clients/graph";
import { speechApi } from "../clients/speech";
import type { ShadowRequest } from "../shell";
import { playPhraseAudio, speakPhrase, stopSpeaking } from "../speech";
import { checkTurn } from "./checkTurn";
import { loadLineAudio } from "./lineAudio";
import { captureFrom, longestTurnMs, loopReducer, newLoop, nextTimer, type LoopState } from "./machine";
import { MIC_RATE, MicSession, type MicFrame } from "./mic";
import { timedSpans } from "./spans";
import { newVad, stepVad, type VadState } from "./vad";

const MS_PER_SYLLABLE = 280;
const VOICE_LIMIT_MS = 4_000;
const METER_FULL = 0.12;
const COMPARE_GAP_MS = 350;

let micWorked = false;

export interface SpeechLoop {
  state: LoopState;
  online: boolean | null;
  sent: boolean;
  opening: boolean;
  nativeMs: number;
  canReplay: boolean;
  hasLine: boolean;
  replaying: "line" | "self" | null;
  start: () => void;
  stopSpeaking: () => void;
  again: () => void;
  hold: () => void;
  cannotSpeak: () => void;
  playLine: () => void;
  replay: (withLine: boolean) => void;
  stopReplay: () => void;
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
  const [canReplay, setCanReplay] = useState(false);
  const [hasLine, setHasLine] = useState(false);
  const [replaying, setReplaying] = useState<SpeechLoop["replaying"]>(null);
  const { phase, turnId } = state;
  const prompted = !request.recall || state.revealed;
  const deviceVoice = request.deviceVoice ?? true;
  const nativeMs = request.audio?.durationMs ?? request.syllables.length * MS_PER_SYLLABLE;

  const mic = useRef<MicSession | null>(null);
  const life = useRef(new AbortController());
  const audio = useRef<Promise<ArrayBuffer | null>>(Promise.resolve(null));
  const promptEnd = useRef<number | null>(null);
  const vad = useRef<VadState>(newVad());
  const recorded = useRef<Float32Array>(new Float32Array());
  const take = useRef<Float32Array | null>(null);
  const replayRun = useRef(0);
  const onFrame = useRef<(frame: MicFrame) => void>(() => {});
  const latest = useRef({ prefs, online, onResult: request.onResult, onDone });
  useEffect(() => {
    latest.current = { prefs, online, onResult: request.onResult, onDone };
  });

  const stopReplay = useCallback(() => {
    replayRun.current += 1;
    mic.current?.stopPlaying();
    setReplaying(null);
  }, []);

  const dropTake = useCallback(() => {
    stopReplay();
    take.current = null;
    setCanReplay(false);
  }, [stopReplay]);

  const closeMic = useCallback(() => {
    dropTake();
    mic.current?.close();
    mic.current = null;
  }, [dropTake]);

  const loseMic = useCallback(() => {
    closeMic();
    dispatch({ type: "hold" });
    dispatch({ type: "interrupted" });
  }, [closeMic]);

  const openSession = useCallback((auto: boolean) => {
    const { signal } = life.current;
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
        if (!signal.aborted && !auto) dispatch({ type: "blocked" });
      })
      .finally(() => {
        if (!signal.aborted) setOpening(false);
      });
  }, [closeMic, loseMic]);
  const start = useCallback(() => openSession(false), [openSession]);

  useEffect(() => {
    const controller = new AbortController();
    life.current = controller;
    audio.current = request.audio ? loadLineAudio(request.audio.ref, controller.signal, request.audio.libraryId) : Promise.resolve(null);
    setHasLine(false);
    void audio.current.then((file) => {
      if (!controller.signal.aborted) setHasLine(file !== null);
    });
    if (micWorked && canSpeak) openSession(true);
    return () => {
      controller.abort();
      closeMic();
      stopSpeaking();
    };
  }, [request, canSpeak, openSession, closeMic]);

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
    dropTake();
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
  }, [phase, turnId, request, nativeMs, prompted, deviceVoice, dropTake]);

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
        if (controller.signal.aborted) return;
        if (!outcome) return dispatch({ type: "notHeard", turnId });
        if (mic.current) {
          take.current = pcm;
          setCanReplay(true);
        }
        setOnline(outcome.result.mode === "full");
        dispatch({ type: "scored", turnId, outcome });
        if (outcome.passed) mic.current?.chime();
        latest.current.onResult?.(outcome.result satisfies ToneCoachResult, outcome.passed);
        void recordTurn(request, outcome.passed);
      },
      () => {
        if (!controller.signal.aborted) dispatch({ type: "notHeard", turnId });
      },
    );
    return () => controller.abort();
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
    if (phase === "quiet") closeMic();
    if (phase === "done") latest.current.onDone();
  }, [phase, closeMic]);

  const replay = useCallback(async (withLine: boolean) => {
    const session = mic.current;
    const pcm = take.current;
    if (!session || !pcm) return;
    dispatch({ type: "hold" });
    stopReplay();
    const run = replayRun.current;
    const stopped = () => replayRun.current !== run;
    if (withLine) {
      setReplaying("line");
      const file = await audio.current;
      const line = file && (await session.decode(file).catch(() => null));
      if (stopped()) return;
      if (line) {
        await session.play(line);
        await new Promise((resolve) => setTimeout(resolve, COMPARE_GAP_MS));
        if (stopped()) return;
      }
    }
    setReplaying("self");
    await session.playRecording(pcm);
    if (!stopped()) setReplaying(null);
  }, [stopReplay]);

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
    canReplay,
    hasLine,
    replaying,
    start,
    stopSpeaking: () => {
      if (phase !== "speak" || !turnId || !mic.current) return;
      const spoke = vad.current.speaking;
      recorded.current = mic.current.finish();
      dispatch({ type: spoke ? "spoke" : "notHeard", turnId });
    },
    again: () => {
      if (mic.current) dispatch({ type: "again", turnId: crypto.randomUUID() });
      else start();
    },
    hold: () => dispatch({ type: "hold" }),
    cannotSpeak: () => dispatch({ type: "cannotSpeak" }),
    playLine,
    replay: (withLine) => void replay(withLine),
    stopReplay,
    reveal: () => dispatch({ type: "reveal" }),
  };
}
