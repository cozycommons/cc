export const FRAME_MS = 20;
export const SILENCE_MS = 900;
const START_MS = 60;
const QUIETEST = 0.004;
const FLOOR_RATE = 0.05;

export interface VadState {
  floor: number;
  loudMs: number;
  quietMs: number;
  elapsedMs: number;
  speaking: boolean;
}

export type VadResult = "waiting" | "speaking" | "ended" | "not_heard";

export function newVad(roomLevels: readonly number[] = []): VadState {
  const floor = Math.max(0.0013, Math.min(0.015, ...roomLevels));
  return { floor, loudMs: 0, quietMs: 0, elapsedMs: 0, speaking: false };
}

export function stepVad(vad: VadState, rms: number, maxMs: number): { vad: VadState; result: VadResult } {
  const elapsedMs = vad.elapsedMs + FRAME_MS;
  const loud = rms > Math.max(QUIETEST, vad.floor * (vad.speaking ? 2 : 3));
  const loudMs = loud ? vad.loudMs + FRAME_MS : 0;
  const speaking = vad.speaking || loudMs >= START_MS;
  const quietMs = speaking && !loud ? vad.quietMs + FRAME_MS : 0;
  const floor = rms < vad.floor || !(speaking || loud) ? vad.floor + (rms - vad.floor) * FLOOR_RATE : vad.floor;
  const next = { floor, loudMs, quietMs, elapsedMs, speaking };
  if (speaking && (quietMs >= SILENCE_MS || elapsedMs >= maxMs)) return { vad: next, result: "ended" };
  if (elapsedMs >= maxMs) return { vad: next, result: "not_heard" };
  return { vad: next, result: speaking ? "speaking" : "waiting" };
}
