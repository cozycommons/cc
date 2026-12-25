import type { GraphEdge, GraphFocusSuggestion, GraphNode, NodeMastery } from "../../../src/contracts/graph.ts";
import type { CourseRef, LaneType } from "../../../src/contracts/watch.ts";

export interface Graph {
  nodes: readonly GraphNode[];
  edges: readonly GraphEdge[];
}

export interface Evidence {
  mastery: NodeMastery;
  updated_at: string;
}

export const FOCUS_LIMIT = 12;
const SUGGESTION_LIMIT = 5;

export function laneOf(node: GraphNode): LaneType | null {
  return "lane" in node ? node.lane : null;
}

export function mergeGraphs(...graphs: Graph[]): Graph {
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  for (const graph of graphs) {
    for (const node of graph.nodes) {
      const before = nodes.get(node.id);
      const courseRefs = node.courseRefs ?? before?.courseRefs;
      nodes.set(node.id, courseRefs ? { ...node, courseRefs } : node);
    }
    for (const edge of graph.edges) edges.set(`${edge.kind} ${edge.from} ${edge.to}`, edge);
  }
  return {
    nodes: [...nodes.values()],
    edges: [...edges.values()].filter((edge) => nodes.has(edge.from) && nodes.has(edge.to)),
  };
}

export function twinWords(graph: Graph): Map<string, string> {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const twins = new Map<string, string>();
  for (const edge of graph.edges) {
    if (edge.kind !== "uses_pattern") continue;
    const word = nodes.get(edge.from);
    const pattern = nodes.get(edge.to);
    if (
      word?.kind === "word" &&
      pattern?.kind === "pattern" &&
      word.lane === pattern.lane &&
      word.label === pattern.label &&
      word.reading === pattern.reading
    ) {
      twins.set(word.id, pattern.id);
    }
  }
  return twins;
}

export function raise(map: Map<string, Evidence>, id: string, mastery: NodeMastery, updated_at: string): void {
  const current = map.get(id);
  if (!current) {
    map.set(id, { mastery, updated_at });
    return;
  }
  map.set(id, {
    mastery: mastery > current.mastery ? mastery : current.mastery,
    updated_at: updated_at > current.updated_at ? updated_at : current.updated_at,
  });
}

export function spread(graph: Graph, evidence: ReadonlyMap<string, Evidence>): Map<string, Evidence> {
  const result = new Map(evidence);
  for (const [word, pattern] of twinWords(graph)) {
    for (const [from, to] of [[word, pattern], [pattern, word]]) {
      const found = evidence.get(from);
      if (found) raise(result, to, found.mastery, found.updated_at);
    }
  }
  for (const edge of graph.edges) {
    if (edge.kind !== "contains_char") continue;
    const word = result.get(edge.from);
    if (word && word.mastery > 0) raise(result, edge.to, 1, word.updated_at);
  }
  return result;
}

export interface ViewGraph {
  nodes: Map<string, GraphNode>;
  edges: GraphEdge[];
  twins: Map<string, string>;
}

export function viewGraph(graph: Graph, lane: LaneType): ViewGraph {
  const twins = twinWords(graph);
  const nodes = new Map<string, GraphNode>();
  for (const node of graph.nodes) {
    const nodeLane = laneOf(node);
    if (!twins.has(node.id) && (nodeLane === null || nodeLane === lane)) nodes.set(node.id, node);
  }
  const otherLane = new Set(graph.nodes.filter((node) => (laneOf(node) ?? lane) !== lane).map((node) => node.id));
  const edges = new Map<string, GraphEdge>();
  for (const edge of graph.edges) {
    if (otherLane.has(edge.from) || otherLane.has(edge.to)) continue;
    const from = twins.get(edge.from) ?? edge.from;
    const to = twins.get(edge.to) ?? edge.to;
    if (from === to || !nodes.has(from) || !nodes.has(to)) continue;
    edges.set(`${edge.kind} ${from} ${to}`, { kind: edge.kind, from, to });
  }
  const connected = new Set([...edges.values()].flatMap((edge) => [edge.from, edge.to]));
  for (const node of nodes.values()) {
    if ((node.kind === "char" || node.kind === "course_lesson") && !connected.has(node.id)) nodes.delete(node.id);
  }
  return { nodes, edges: [...edges.values()], twins };
}

export function neighbors(view: ViewGraph, id: string): GraphNode[] {
  const found = new Map<string, GraphNode>();
  for (const edge of view.edges) {
    const other = edge.from === id ? edge.to : edge.to === id ? edge.from : null;
    const node = other === null ? undefined : view.nodes.get(other);
    if (node) found.set(node.id, node);
  }
  return [...found.values()];
}

export function prerequisitesOf(view: ViewGraph, id: string): string[] {
  return view.edges.filter((edge) => edge.kind === "builds_on" && edge.from === id).map((edge) => edge.to);
}

export function dependentsOf(view: ViewGraph, id: string): string[] {
  return view.edges.filter((edge) => edge.kind === "builds_on" && edge.to === id).map((edge) => edge.from);
}

export function clipIdsOf(view: ViewGraph, id: string): string[] {
  return neighbors(view, id).flatMap((node) => (node.kind === "clip" ? [node.clipId] : []));
}

export function uniqueCourses(refs: readonly CourseRef[]): CourseRef[] {
  return [...new Map(refs.map((ref) => [`${ref.libraryLabel}/${ref.lessonId}`, ref])).values()];
}

export function courseRefsOf(view: ViewGraph, id: string): CourseRef[] {
  const linked = view.edges.flatMap((edge) => {
    const target = edge.kind === "taught_in_course" && edge.from === id ? view.nodes.get(edge.to) : undefined;
    return target?.kind === "course_lesson" ? [target.course] : [];
  });
  return uniqueCourses([...(view.nodes.get(id)?.courseRefs ?? []), ...linked]).slice(0, 12);
}

export function coursesOf(graph: Graph, ids: readonly string[]): CourseRef[] {
  const taught = new Set(ids);
  for (const edge of graph.edges) if (edge.kind === "uses_pattern" && ids.includes(edge.from)) taught.add(edge.to);
  const lessons = new Set(graph.edges.flatMap((edge) => (edge.kind === "taught_in_course" && taught.has(edge.from) ? [edge.to] : [])));
  return uniqueCourses(
    graph.nodes.flatMap((node) => {
      if (node.kind === "course_lesson") return lessons.has(node.id) ? [node.course] : [];
      return taught.has(node.id) ? (node.courseRefs ?? []) : [];
    }),
  );
}

export interface RecommendInput {
  lane: LaneType;
  mastery: (id: string) => NodeMastery;
  focus: readonly string[];
  due: ReadonlySet<string>;
}

export function recommend(graph: Graph, { lane, mastery, focus, due }: RecommendInput): GraphFocusSuggestion[] {
  const view = viewGraph(graph, lane);
  const otherLane = new Set(graph.nodes.filter((node) => (laneOf(node) ?? lane) !== lane).map((node) => node.id));
  const pinned = [...new Set(focus.map((id) => view.twins.get(id) ?? id))].filter((id) => !otherLane.has(id));
  const dueIds = new Set([...due].map((id) => view.twins.get(id) ?? id));

  const suggestion = (id: string, reason: GraphFocusSuggestion["reason"], headline: string): GraphFocusSuggestion => {
    const courseRefs = courseRefsOf(view, id);
    return {
      nodeId: id,
      mastery: mastery(id),
      reason,
      headline: headline.slice(0, 200),
      clipIds: clipIdsOf(view, id).slice(0, 6),
      ...(courseRefs.length > 0 ? { courseRefs } : {}),
    };
  };
  const labelOf = (id: string) => view.nodes.get(id)?.label ?? id.split(":")[id.startsWith("word:") ? 2 : 1];

  const candidates: { tier: number; unlocks: number; item: GraphFocusSuggestion }[] = [];
  for (const node of view.nodes.values()) {
    if (node.kind !== "pattern" && node.kind !== "word" && node.kind !== "tone_pair") continue;
    const level = mastery(node.id);
    if (pinned.includes(node.id) || level === 3) continue;
    const prerequisites = prerequisitesOf(view, node.id);
    const unlocks = dependentsOf(view, node.id).filter((id) => mastery(id) === 0).length;
    const add = (tier: number, reason: GraphFocusSuggestion["reason"], headline: string) =>
      candidates.push({ tier, unlocks, item: suggestion(node.id, reason, headline) });

    if (dueIds.has(node.id)) add(0, "due_review", `${node.label} is due for review`);
    else if (level === 2) add(1, "almost_mastered", `You can say ${node.label}. One more step to master it`);
    else if (!prerequisites.every((id) => mastery(id) >= 1) || (node.kind === "word" && unlocks === 0)) continue;
    else {
      const tier = level === 0 && prerequisites.length > 0 ? 2 : 3;
      const headline =
        tier === 2
          ? `You know ${prerequisites.map(labelOf).join(" and ")}. Try ${node.label} next`
          : unlocks > 0
            ? `${node.label} opens up ${unlocks === 1 ? "another pattern" : `${unlocks} more patterns`}`
            : node.kind === "tone_pair"
              ? neighbors(view, node.id).length > 0
                ? `Hear the difference between ${node.label}`
                : node.gloss
              : level === 0
                ? `Meet ${node.label}, ${node.gloss}`
                : `Practice saying ${node.label}`;
      add(tier, unlocks > 0 ? "unlocks_most" : "new_pattern", headline);
    }
  }
  candidates.sort((a, b) => a.tier - b.tier || b.unlocks - a.unlocks);

  return [
    ...pinned.map((id) => suggestion(id, "pinned", `${labelOf(id)} is in your focus`)),
    ...candidates.slice(0, SUGGESTION_LIMIT).map((candidate) => candidate.item),
  ];
}

const mandarinMarks = ["\u0304", "\u0301", "\u030c", "\u0300"];

export function syllablesOf(lane: LaneType, label: string, reading: string) {
  const chars = Array.from(label).filter((char) => /\p{Script=Han}/u.test(char));
  const readings = reading.split(/\s+/);
  if (chars.length !== readings.length) return null;
  return chars.map((char, index) => {
    const syllable = readings[index];
    const mark = mandarinMarks.findIndex((accent) => syllable.normalize("NFD").includes(accent));
    const tone = lane === "cantonese" ? Number(syllable.at(-1)) : mark === -1 ? 5 : mark + 1;
    return { char, reading: syllable, tone };
  });
}
