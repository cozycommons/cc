import type { BiteAudio, LaneType, MediaRef } from "../../src/contracts/watch.ts";
import manifest from "./starterAudio.json";

/** The label of recordings that ship with the site. No Fridge library has it. */
const STARTER_AUDIO_LABEL = "sprout-starter-audio";

export type Recordings = Partial<Record<string, { text: string; durationMs: number }>>;
const recordings: Recordings = manifest;

/** Each recording names the words it says, so an edited or swapped phrase goes silent and fails the tests instead of playing the wrong words. */
export const recordingOf = (from: Recordings, id: string, text: string) => (from[id]?.text === text ? from[id] : null);

export function starterAudio(lane: LaneType, biteId: string, phraseId: string, text: string): BiteAudio | null {
  const id = `${lane}/${biteId}-${phraseId}`;
  const recording = recordingOf(recordings, id, text);
  if (!recording) return null;
  return {
    ref: { label: STARTER_AUDIO_LABEL, path: `${id}.mp3` },
    speakerId: `starter-${lane}`, source: "neural", leadMs: 0, durationMs: recording.durationMs,
  };
}

/** The address of a recording that ships with the site, or null for one in Fridge. */
export const starterAudioUrl = ({ label, path }: MediaRef): string | null =>
  label === STARTER_AUDIO_LABEL ? `/starter-audio/${path}` : null;
