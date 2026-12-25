import { encodeSpeechFrame, type AsrScore, type SpeechTarget } from "../../../src/contracts/speech.ts";
import type { F0Track } from "../../../src/contracts/watch.ts";
import type { VoiceRef } from "../../../src/contracts/words.ts";
import { speechApi } from "../clients/speech";
import { scoreContour, trackF0, type Span } from "../pitch";
import type { TurnOutcome } from "./machine";
import { segmentSyllables, spansFromAsr } from "./spans";
import { mergeToneCoach, passes } from "./toneCoach";

const COACH_WAIT_MS = 7_000;
const MIN_VOICED_MS = 80;

export interface Turn {
  target: SpeechTarget;
  pcm: Float32Array;
  nativeF0: F0Track | null;
  nativeSpans?: Span[] | null;
  voice: VoiceRef | null;
  signal: AbortSignal;
}

function toPcm16(pcm: Float32Array): Int16Array {
  return Int16Array.from(pcm, (value) => Math.round(Math.max(-1, Math.min(1, value)) * 32767));
}

async function askCoach({ target, pcm, signal }: Turn): Promise<AsrScore | null> {
  const wait = new AbortController();
  const giveUp = () => wait.abort();
  const timer = setTimeout(giveUp, COACH_WAIT_MS);
  signal.addEventListener("abort", giveUp);
  try {
    signal.throwIfAborted();
    const frame = encodeSpeechFrame(target, toPcm16(pcm));
    const score = await speechApi.score(frame, wait.signal);
    return score.turnId === target.turnId ? score : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", giveUp);
  }
}

export async function checkTurn(turn: Turn, online: boolean): Promise<TurnOutcome | null> {
  const { target, pcm, nativeF0, nativeSpans, voice } = turn;
  const asking = online ? askCoach(turn) : null;
  const track = trackF0(pcm, target.sampleRate);
  const asr = await asking;

  const voicedMs = track.st10.filter((value) => value !== null).length * track.stepMs;
  if (asr ? asr.syllables.every((row) => row.match === "missed") : voicedMs < MIN_VOICED_MS) return null;

  const { lane, syllables, strictness } = target;
  const spans = asr ? spansFromAsr(asr, target, track) : segmentSyllables(track, lane, syllables);
  const native = nativeF0 && {
    track: nativeF0,
    spans: nativeSpans ?? segmentSyllables(nativeF0, lane, syllables, asr ? spans : undefined),
  };
  const contour = scoreContour(track, spans, target, native, voice);
  const result = mergeToneCoach(target, asr, contour);
  return { result, contour, passed: passes(result, strictness) };
}
