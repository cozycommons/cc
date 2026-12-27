import { useCallback, useEffect, useMemo, useState } from "react";
import type { GraphProgress, NodeMastery } from "../../../src/contracts/graph.ts";
import type { LaneType } from "../../../src/contracts/watch.ts";
import type { KnownWord } from "../../../src/contracts/words.ts";
import type { EarCard } from "../api";
import { graphApi } from "../clients/graph";
import { wordsApi } from "../clients/words";
import { spread, type Evidence, type Graph } from "../graph/model";

export function useProgress(graph: Graph) {
  const [rows, setRows] = useState<GraphProgress[] | null>(null);
  const [failed, setFailed] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setRows((await graphApi.progress()).nodes ?? []);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const mastery = useMemo(
    () => spread(graph, new Map<string, Evidence>((rows ?? []).map((row) => [row.node_id, row]))),
    [graph, rows],
  );
  const masteryOf = useCallback((id: string): NodeMastery => mastery.get(id)?.mastery ?? 0, [mastery]);
  return { masteryOf, refresh, failed, settled: rows !== null || failed };
}

export function countLearnedWords(
  lane: LaneType,
  known: readonly KnownWord[],
  cards: readonly EarCard[] = [],
): number {
  const seen = new Set<string>();
  for (const item of known) {
    if (item.lane === lane) seen.add(`${item.word.trim()}:${item.reading.trim()}`);
  }
  for (const card of cards) {
    if (card.source_kind === "watch" || card.reps < 2 || card.stability < 3) continue;
    const text = lane === "cantonese" ? card.canto_trad.trim() : card.mando_trad.trim();
    const reading = lane === "cantonese" ? card.canto_jyutping.trim() : card.mando_pinyin.trim();
    if (text) seen.add(`${text}:${reading}`);
  }
  return seen.size;
}

export function useLearnedWords(lane: LaneType, cards: readonly EarCard[] | null): number | null {
  const [known, setKnown] = useState<KnownWord[] | null>(null);
  useEffect(() => {
    let active = true;
    wordsApi.list().then(
      (list) => {
        if (active) setKnown(list.known ?? []);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, []);
  return useMemo(() => (known && cards ? countLearnedWords(lane, known, cards) : null), [lane, known, cards]);
}
