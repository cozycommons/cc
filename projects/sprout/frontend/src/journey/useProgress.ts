import { useCallback, useEffect, useMemo, useState } from "react";
import type { GraphProgress, NodeMastery } from "../../../src/contracts/graph.ts";
import { graphApi } from "../clients/graph";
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
