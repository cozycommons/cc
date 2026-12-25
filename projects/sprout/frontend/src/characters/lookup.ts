import type { LaneType } from "../../../src/contracts/watch.ts";
import { coreGraph } from "../graph/core";
import { viewGraph, type Graph } from "../graph/model";
import type { CharEntry } from "./data";

export interface RelatedWord {
  label: string;
  reading: string;
  gloss: string;
  nodeId: string | null;
  fromGraph: boolean;
}

export interface RelatedWordsOptions {
  lane: LaneType;
  graph?: Graph;
  excludeWord?: string;
  extraWords?: readonly string[];
  savedWords?: readonly { text: string; reading?: string; gloss?: string }[];
  limit?: number;
}

let cachedMap: ReadonlyMap<string, CharEntry> | null = null;
let inflight: Promise<ReadonlyMap<string, CharEntry>> | null = null;

export function peekCharacterData(): ReadonlyMap<string, CharEntry> | null {
  return cachedMap;
}

export function loadCharacterData(): Promise<ReadonlyMap<string, CharEntry>> {
  if (cachedMap) return Promise.resolve(cachedMap);
  if (!inflight) {
    inflight = import("./data").then((mod) => {
      cachedMap = mod.characterData;
      return mod.characterData;
    });
  }
  return inflight;
}

export function clearCharacterDataCache(): void {
  cachedMap = null;
  inflight = null;
}

const MANDARIN_MARKS = ["\u0304", "\u0301", "\u030c", "\u0300"] as const;

export function parseTone(lane: LaneType, reading: string): number {
  const trimmed = reading.trim();
  if (!trimmed) return lane === "cantonese" ? 1 : 5;
  if (lane === "cantonese") {
    const n = Number(trimmed.at(-1));
    return n >= 1 && n <= 6 ? n : 1;
  }
  const nfd = trimmed.normalize("NFD");
  const idx = MANDARIN_MARKS.findIndex((mark) => nfd.includes(mark));
  return idx === -1 ? 5 : idx + 1;
}

const cleanWord = (text: string) => text.replace(/[….,!?，。！？\s]/g, "");

export function relatedWordsForChar(char: string, options: RelatedWordsOptions): RelatedWord[] {
  const { lane, graph = coreGraph, excludeWord = "", extraWords = [], savedWords = [], limit = 6 } = options;
  const excluded = cleanWord(excludeWord);
  const seen = new Set<string>(excluded ? [excluded] : []);
  const results: RelatedWord[] = [];

  const push = (item: RelatedWord) => {
    const key = cleanWord(item.label);
    if (!key || key === char || seen.has(key) || results.length >= limit) return;
    seen.add(key);
    results.push(item);
  };

  // Preserve clip-supplied alsoIn words first so Watch tests and clip context stay primary.
  const view = viewGraph(graph, lane);
  const byCleanLabel = new Map<string, { id: string; label: string; reading: string; gloss: string }>();
  for (const node of view.nodes.values()) {
    if (node.kind !== "pattern" && node.kind !== "word") continue;
    const key = cleanWord(node.label);
    if (!byCleanLabel.has(key) || node.kind === "pattern") {
      byCleanLabel.set(key, { id: node.id, label: node.label, reading: node.reading, gloss: node.gloss });
    }
  }

  for (const word of extraWords) {
    const match = byCleanLabel.get(cleanWord(word));
    push({
      label: word,
      reading: match?.reading ?? "",
      gloss: match?.gloss ?? "",
      nodeId: match?.id ?? null,
      fromGraph: match !== undefined,
    });
  }

  // Dynamic Learning Graph lookup: patterns first, then words sharing this character in the active lane.
  const graphMatches = [...view.nodes.values()]
    .filter(
      (node): node is Extract<typeof node, { kind: "pattern" | "word" }> =>
        (node.kind === "pattern" || node.kind === "word") && node.label.includes(char),
    )
    .sort((a, b) => (a.kind === b.kind ? a.label.length - b.label.length : a.kind === "pattern" ? -1 : 1));

  for (const node of graphMatches) {
    push({
      label: node.label,
      reading: node.reading,
      gloss: node.gloss,
      nodeId: node.id,
      fromGraph: true,
    });
  }

  // Learner's saved words sharing this character.
  for (const saved of savedWords) {
    if (!saved.text.includes(char)) continue;
    push({
      label: saved.text,
      reading: saved.reading ?? "",
      gloss: saved.gloss ?? "",
      nodeId: null,
      fromGraph: false,
    });
  }

  return results;
}
