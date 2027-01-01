import type { StarterLanguage } from "./languages";
import { playPhraseAudio } from "./speech";
import manifest from "./spokenLines.json";
import { recordingOf, type Recordings } from "./starterAudio";

/** A line that somebody says in the level check or in a story. */
export interface SpokenLine {
  /** Names its recording, once for each language. */
  id: string;
  text: string;
  /** What the device voice is given when it would read the text with another tone. */
  sounds?: string;
}

interface SayOptions {
  /** How fast the device voice reads it. A recording already has the right speed. */
  rate?: number;
  fast?: boolean;
  /** A second person says it. */
  other?: boolean;
}

const FAST = 1.15;
const DEVICE_RATE = 0.92;

/** The address of a line's recording, or null when there is none that says exactly these words. */
export function lineAudioUrl(lane: StarterLanguage, { id, text }: SpokenLine, other = false, from: Recordings = manifest): string | null {
  const names = other ? [`${id}-other`, id] : [id];
  const name = names.find((entry) => recordingOf(from, `${lane}/${entry}`, text));
  return name ? `/spoken-lines/${lane}/${name}.mp3` : null;
}

/** Plays a line's recording, or reads it with the device voice. */
export function sayLine(line: SpokenLine, lane: StarterLanguage, { rate = DEVICE_RATE, fast = false, other = false }: SayOptions = {}): Promise<void> {
  const speed = fast ? FAST : 1;
  const url = lineAudioUrl(lane, line, other);
  return playPhraseAudio(url ?? undefined, line.sounds ?? line.text, lane, url ? speed : fast ? FAST : rate, other);
}
