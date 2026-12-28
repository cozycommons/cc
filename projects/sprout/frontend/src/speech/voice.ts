import { trackF0 } from "../pitch";
import { MIC_RATE } from "./mic";

const VOICED_MS = 80;

/** Whether a recording holds a voice. A second opinion for voices too quiet or too low for the loudness check. */
export function hasVoice(pcm: Float32Array): boolean {
  const { st10, stepMs } = trackF0(pcm, MIC_RATE);
  return st10.filter((value) => value !== null).length * stepMs >= VOICED_MS;
}
