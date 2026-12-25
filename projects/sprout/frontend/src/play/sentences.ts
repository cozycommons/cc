import { hanOf, type BiteItem, type LaneType, type MediaRef } from "../../../src/contracts/watch.ts";
import type { SavedLine } from "../../../src/contracts/words.ts";
import { coreGraph } from "../graph/core";
import type { Graph } from "../graph/model";
import { phrasesOf, stops } from "../journey/stops";
import type { ShadowRequest } from "../shell";
import { familyWeek } from "../table/openBites";
import { shuffled } from "../words/session";
import { syllablesOf, type Syllable } from "../words/syllables";
import { segmentSentence } from "./tiles";

export interface PlaySentence {
  id: string;
  lane: LaneType;
  text: string;
  reading: string;
  english: string;
  syllables: readonly Syllable[] | null;
  audioRef: MediaRef | null;
  audioMeta: { leadMs: number; durationMs: number } | null;
  nodeIds: string[];
  source: "saved" | "bite" | "journey";
  kidSafe: boolean;
}

export interface DeckInput {
  lane: LaneType;
  kidsMode: boolean;
  savedLines?: readonly SavedLine[];
  bites?: readonly BiteItem[];
  graph?: Graph;
  limit?: number;
  round?: number;
}

export function inferNodeIds(lane: LaneType, text: string, graph: Graph = coreGraph): string[] {
  const ids = new Set<string>();
  for (const node of graph.nodes) {
    if (node.kind !== "pattern" && node.kind !== "word") continue;
    if (node.lane !== lane) continue;
    const parts = node.label.split(/…|\.{3}/).filter(Boolean);
    if (parts.length > 0 && parts.every((part) => text.includes(part))) {
      ids.add(node.id);
    }
  }
  return [...ids];
}

function validChunkRange(lane: LaneType, text: string, reading: string, kidsMode: boolean): boolean {
  const chunks = segmentSentence(lane, text, reading);
  const max = kidsMode ? 5 : 8;
  return chunks.length >= 2 && chunks.length <= max;
}

export function buildPlayDeck({
  lane,
  kidsMode,
  savedLines = [],
  bites = [],
  graph = coreGraph,
  limit = 6,
  round = 0,
}: DeckInput): PlaySentence[] {
  const seen = new Set<string>();
  const savedDeck: PlaySentence[] = [];
  const biteDeck: PlaySentence[] = [];
  const journeyDeck: PlaySentence[] = [];

  const addUnique = (bucket: PlaySentence[], item: PlaySentence) => {
    const key = hanOf(item.text);
    if (!key || seen.has(key)) return;
    if (!validChunkRange(item.lane, item.text, item.reading, kidsMode)) return;
    seen.add(key);
    bucket.push(item);
  };

  // 1. User's saved sentences (with real clip audio when available).
  for (const line of savedLines) {
    if (line.lane !== lane || !line.english.trim()) continue;
    addUnique(savedDeck, {
      id: `saved:${line.clip_id}/${line.line_id}`,
      lane,
      text: line.text,
      reading: "",
      english: line.english,
      syllables: null,
      audioRef: line.clip_audio_ref,
      audioMeta: null,
      nodeIds: inferNodeIds(lane, line.text, graph),
      source: "saved",
      kidSafe: true,
    });
  }

  // 2. Published bites with real audio (or open family bites).
  for (const bite of bites) {
    if (bite.lane !== lane || bite.kind === "clip") continue;
    if (kidsMode && !bite.kidSafe) continue;
    for (const phrase of bite.phrases) {
      const reading = phrase.syllables.map((s) => s.reading).join(" ");
      const nodeIds = [
        ...new Set([
          ...bite.patternTags.map((tag) => `pattern:${tag}`),
          ...inferNodeIds(lane, phrase.text, graph),
        ]),
      ];
      addUnique(biteDeck, {
        id: `bite:${bite.id}/${phrase.id}`,
        lane,
        text: phrase.text,
        reading,
        english: phrase.english,
        syllables: phrase.syllables,
        audioRef: phrase.audio?.ref ?? null,
        audioMeta: phrase.audio ? { leadMs: phrase.audio.leadMs, durationMs: phrase.audio.durationMs } : null,
        nodeIds,
        source: "bite",
        kidSafe: bite.kidSafe,
      });
    }
  }

  // 3. Core Journey stop phrases (100% open, directly tied to Learning Graph nodes).
  for (const stop of stops) {
    for (const phrase of phrasesOf(stop, lane)) {
      const syls = syllablesOf(lane, phrase.text, phrase.reading);
      const nodeIds = [...new Set([...phrase.nodes, ...inferNodeIds(lane, phrase.text, graph)])];
      addUnique(journeyDeck, {
        id: `journey:${stop.id}:${hanOf(phrase.text)}`,
        lane,
        text: phrase.text,
        reading: phrase.reading,
        english: phrase.english,
        syllables: syls,
        audioRef: null,
        audioMeta: null,
        nodeIds,
        source: "journey",
        kidSafe: true,
      });
    }
  }

  // 4. Open family week phrases as additional rich everyday sentences.
  for (const slot of familyWeek[lane]) {
    for (const bite of slot) {
      if (bite.kind === "clip") continue;
      for (const phrase of bite.phrases) {
        const reading = phrase.syllables.map((s) => s.reading).join(" ");
        const nodeIds = [
          ...new Set([
            ...bite.patternTags.map((tag) => `pattern:${tag}`),
            ...inferNodeIds(lane, phrase.text, graph),
          ]),
        ];
        addUnique(journeyDeck, {
          id: `family:${bite.id}/${phrase.id}`,
          lane,
          text: phrase.text,
          reading,
          english: phrase.english,
          syllables: phrase.syllables,
          audioRef: null,
          audioMeta: null,
          nodeIds,
          source: "journey",
          kidSafe: bite.kidSafe,
        });
      }
    }
  }

  const ordered = [
    ...savedDeck,
    ...shuffled(biteDeck, `bites:${lane}:${round}`),
    ...shuffled(journeyDeck, `journey:${lane}:${round}:${kidsMode ? "kids" : "adult"}`),
  ];

  return ordered.slice(0, limit);
}

export function shadowRequestFor(sentence: PlaySentence, onProgress?: () => void): ShadowRequest | null {
  const syllables = sentence.syllables ?? syllablesOf(sentence.lane, sentence.text, sentence.reading);
  if (!syllables || syllables.length === 0) return null;
  return {
    lane: sentence.lane,
    text: sentence.text,
    english: sentence.english,
    syllables: syllables.map((s) => ({ ...s, asrOk: true })),
    audio: sentence.audioRef
      ? {
          ref: sentence.audioRef,
          leadMs: sentence.audioMeta?.leadMs ?? 0,
          durationMs: sentence.audioMeta?.durationMs ?? syllables.length * 280,
        }
      : null,
    f0: null,
    deviceVoice: false,
    nodeIds: sentence.nodeIds,
    onProgress,
  };
}
