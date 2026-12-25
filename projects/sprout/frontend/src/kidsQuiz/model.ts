import type { AvatarId } from "../../../src/contracts/table.ts";
import type { FeedManifest, LaneType, MediaRef } from "../../../src/contracts/watch.ts";
import { pictureRounds } from "../kids/data";
import type { PictureId } from "../kids/pictures";
import { shuffled, type StudyItem } from "../words/session";
import { syllablesOf, type Syllable } from "../words/syllables";

export type QuizMedia =
  | { kind: "poster"; ref: MediaRef; alt: string; clipId: string }
  | { kind: "picture"; pictureId: PictureId; alt: string }
  | { kind: "critter"; critterId: AvatarId; alt: string };

export interface QuizWord {
  id: string;
  text: string;
  reading: string;
  english: string;
  syllables: readonly Syllable[];
  nodeId: string | null;
}

export interface QuizRound {
  id: string;
  target: QuizWord;
  choices: readonly QuizWord[];
  media: QuizMedia;
  audioRef: MediaRef | null;
  clipNodeId: string | null;
}

export interface BuildQuizInput {
  lane: LaneType;
  items: readonly StudyItem[];
  feed: FeedManifest | null;
  feedLabel: string | null;
  kidsOnly: boolean;
  choiceCount: 2 | 3;
  companion: AvatarId;
  limit?: number;
  seed?: string;
}

const DEFAULT_LIMIT = 8;

const pictureMatchers: readonly { id: PictureId; words: readonly string[]; english: readonly string[] }[] = [
  { id: "cat", words: ["貓"], english: ["cat", "kitten"] },
  { id: "dog", words: ["狗"], english: ["dog", "puppy"] },
  { id: "book", words: ["書"], english: ["book"] },
  { id: "pillow", words: ["枕頭"], english: ["pillow"] },
  { id: "fruit", words: ["生果", "水果"], english: ["fruit"] },
  { id: "shoes", words: ["鞋", "鞋子"], english: ["shoe", "shoes"] },
  { id: "soup", words: ["湯"], english: ["soup"] },
  { id: "tea", words: ["茶", "奶茶", "紅茶"], english: ["tea"] },
  { id: "home", words: ["屋企", "家"], english: ["home", "house"] },
  { id: "sugar", words: ["糖"], english: ["sugar", "candy"] },
];

export function wordNodeId(lane: LaneType, word: string, reading: string): string | null {
  const cleanWord = word.trim();
  const cleanReading = reading.trim();
  if (!cleanWord || !cleanReading || cleanWord.includes(":") || cleanReading.includes(":")) return null;
  return `word:${lane}:${cleanWord}:${cleanReading}`;
}

export function quizGraphNodes(round: QuizRound): string[] {
  const nodes: string[] = [];
  if (round.target.nodeId) nodes.push(round.target.nodeId);
  if (round.clipNodeId) nodes.push(round.clipNodeId);
  return nodes;
}

function matchStarterPicture(text: string, english: string): PictureId | null {
  const senses = english
    .toLowerCase()
    .split(/[,;/]/)
    .map((sense) => sense.trim().replace(/^(?:an?|the) /, ""));
  const match = pictureMatchers.find(
    (entry) => entry.words.includes(text) || senses.some((sense) => entry.english.includes(sense)),
  );
  return match?.id ?? null;
}

function samePicture(a: QuizMedia, b: QuizMedia): boolean {
  return a.kind === "picture" && b.kind === "picture" && a.pictureId === b.pictureId;
}

interface Candidate {
  id: string;
  word: QuizWord;
  media: QuizMedia;
  audioRef: MediaRef | null;
  clipNodeId: string | null;
  priority: number;
}

export function buildQuizRounds({
  lane,
  items,
  feed,
  feedLabel,
  kidsOnly,
  choiceCount,
  companion,
  limit = DEFAULT_LIMIT,
  seed = "quiz",
}: BuildQuizInput): QuizRound[] {
  const starterRounds = pictureRounds(lane);
  const starterCandidates: Candidate[] = starterRounds.map((round) => {
    const reading = round.target.syllables.map((s) => s.reading).join(" ");
    return {
      id: `starter-${round.id}`,
      word: {
        id: round.target.id,
        text: round.target.text,
        reading,
        english: round.target.english,
        syllables: round.target.syllables,
        nodeId: wordNodeId(lane, round.target.text, reading),
      },
      media: { kind: "picture", pictureId: round.picture, alt: round.target.english },
      audioRef: null,
      clipNodeId: null,
      priority: 1,
    };
  });

  const clipsById = new Map((feed?.clips ?? []).map((clip) => [clip.clipId, clip]));
  const savedCandidates: Candidate[] = [];
  const seenText = new Set<string>();

  for (const item of items) {
    if (item.lane !== lane) continue;
    const text = item.text.trim();
    if (!text || seenText.has(text)) continue;

    const clipId = item.saved?.clip_id || "";
    const clip = clipId ? clipsById.get(clipId) : undefined;
    const audioRef = item.saved?.clip_audio_ref ?? null;
    if (kidsOnly && (clipId || audioRef) && !clip?.kidSafe) continue;
    const matchedPicture = matchStarterPicture(text, item.card.english);

    let media: QuizMedia | null = null;
    let priority = 0;

    if (clip && feedLabel && clip.posterPath) {
      media = {
        kind: "poster",
        ref: { label: feedLabel, path: clip.posterPath },
        alt: clip.title || item.card.english,
        clipId: clip.clipId,
      };
      priority = audioRef ? 4 : 3;
    } else if (matchedPicture) {
      media = { kind: "picture", pictureId: matchedPicture, alt: item.card.english };
      priority = audioRef ? 3 : 2;
    } else if (audioRef) {
      media = { kind: "critter", critterId: companion, alt: item.card.english };
      priority = 2;
    }

    if (!media) continue;
    seenText.add(text);

    const syllables = syllablesOf(lane, text, item.reading) ?? [];
    const reading = item.reading.trim();
    savedCandidates.push({
      id: `saved-${item.card.id}`,
      word: {
        id: `card-${item.card.id}`,
        text,
        reading,
        english: item.card.english,
        syllables,
        nodeId: wordNodeId(lane, text, reading),
      },
      media,
      audioRef,
      clipNodeId: clip ? `clip:${clip.clipId}` : null,
      priority,
    });
  }

  savedCandidates.sort((a, b) => b.priority - a.priority);

  const combined: Candidate[] = [...savedCandidates];
  for (const starter of starterCandidates) {
    if (seenText.has(starter.word.text)) continue;
    seenText.add(starter.word.text);
    combined.push(starter);
  }

  const selected = combined.slice(0, Math.max(1, limit));

  return selected.map((candidate, index) => {
    const others = shuffled(
      combined.filter((entry) => !samePicture(entry.media, candidate.media)).map((entry) => entry.word).filter(
        (other) =>
          other.id !== candidate.word.id &&
          other.text !== candidate.word.text &&
          other.english.toLowerCase() !== candidate.word.english.toLowerCase(),
      ),
      `${seed}:distractors:${lane}:${candidate.id}:${index}`,
    );

    const picked = [candidate.word, ...others.slice(0, choiceCount - 1)];
    const choices = shuffled(picked, `${seed}:choices:${lane}:${candidate.id}:${choiceCount}`);

    return {
      id: candidate.id,
      target: candidate.word,
      choices,
      media: candidate.media,
      audioRef: candidate.audioRef,
      clipNodeId: candidate.clipNodeId,
    };
  });
}
