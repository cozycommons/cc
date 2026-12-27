import type { BiteAudio, LaneType, MediaRef } from "../../src/contracts/watch.ts";
import durations from "./starterAudio.json";

/** The label of recordings that ship with the site. No Fridge library has it. */
const STARTER_AUDIO_LABEL = "sprout-starter-audio";

const recorded: Partial<Record<LaneType, Record<string, number>>> = durations;

/** Looked up by the exact text, so an edited phrase goes silent and fails the tests instead of playing its old words. */
export function starterAudio(lane: LaneType, biteId: string, phraseId: string, text: string): BiteAudio | null {
  const durationMs = recorded[lane]?.[text];
  if (!durationMs) return null;
  return {
    ref: { label: STARTER_AUDIO_LABEL, path: `${lane}/${biteId}-${phraseId}.mp3` },
    speakerId: `starter-${lane}`, source: "neural", leadMs: 0, durationMs,
  };
}

/** The address of a recording that ships with the site, or null for one in Fridge. */
export const starterAudioUrl = ({ label, path }: MediaRef): string | null =>
  label === STARTER_AUDIO_LABEL ? `/starter-audio/${path}` : null;
