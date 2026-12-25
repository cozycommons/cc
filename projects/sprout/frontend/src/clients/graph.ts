import type { GraphFocusSuggestion, GraphProgress, NodeMastery } from "../../../src/contracts/graph.ts";
import { api } from "../api";

const base = "/api/sprout/graph";

export const graphApi = {
  progress: () => api<{ nodes: GraphProgress[] }>(`${base}/progress`),
  setMastery: (node_id: string, mastery: NodeMastery) =>
    api<GraphProgress>(`${base}/progress`, { method: "PUT", body: JSON.stringify({ node_id, mastery }) }),
  event: (node_id: string, event: "exposed" | "recognized" | "spoken" | "mastered") =>
    api<GraphProgress>(`${base}/node-event`, { method: "POST", body: JSON.stringify({ node_id, event }) }),
  focus: () => api<{ suggestions: GraphFocusSuggestion[] }>(`${base}/focus`),
};
