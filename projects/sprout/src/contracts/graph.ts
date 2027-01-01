import { z } from "zod";
import { CourseRef, CourseRefs, HanChar, Lane, Slug } from "./watch.ts";

export const NodeMastery = z.literal([0, 1, 2, 3]);
export type NodeMastery = z.infer<typeof NodeMastery>;
export const masteryNames = ["unseen", "recognized", "spoken", "mastered"] as const;

export const NodeId = z
  .string()
  .max(300)
  .regex(/^(?:pattern|word|char|tone_pair|clip|course_lesson):.+$/)
  .describe("<kind>:<ref>. The same id is used for saved progress.");

/** Words whose reading was corrected. Saved progress keeps the old id, so ids are read through this. */
const correctedIds: Record<string, string> = { "word:mandarin:差不多:chà bù duō": "word:mandarin:差不多:chà bu duō" };
export const currentNodeId = (id: string) => correctedIds[id] ?? id;
export const earlierNodeIds = (id: string) => Object.keys(correctedIds).filter((earlier) => correctedIds[earlier] === id);

const base = {
  id: NodeId,
  label: z.string().min(1).max(200),
  gloss: z.string().max(300),
  courseRefs: CourseRefs.optional(),
};

export const GraphNode = z.discriminatedUnion("kind", [
  z.strictObject({ ...base, kind: z.literal("pattern"), lane: Lane, reading: z.string().min(1).max(160), patternId: Slug }),
  z.strictObject({ ...base, kind: z.literal("word"), lane: Lane, reading: z.string().min(1).max(160), lexKey: z.string().max(240) }),
  z.strictObject({ ...base, kind: z.literal("char"), char: HanChar }),
  z.strictObject({ ...base, kind: z.literal("tone_pair"), lane: Lane, biteId: Slug }),
  z.strictObject({ ...base, kind: z.literal("clip"), lane: Lane, clipId: Slug }),
  z.strictObject({ ...base, kind: z.literal("course_lesson"), course: CourseRef }),
]);
export type GraphNode = z.infer<typeof GraphNode>;
export type GraphNodeKind = GraphNode["kind"];

export function nodeRef(node: GraphNode): string {
  switch (node.kind) {
    case "pattern": return node.patternId;
    case "word": return node.lexKey;
    case "char": return node.char;
    case "tone_pair": return node.biteId;
    case "clip": return node.clipId;
    case "course_lesson": return node.course.lessonId;
  }
}

export const GraphEdgeKind = z.enum([
  "uses_pattern",
  "contains_char",
  "appears_in_clip",
  "taught_in_course",
  "minimal_pair_of",
  "builds_on",
]);
export type GraphEdgeKind = z.infer<typeof GraphEdgeKind>;

export const GraphEdge = z.strictObject({ kind: GraphEdgeKind, from: NodeId, to: NodeId });
export type GraphEdge = z.infer<typeof GraphEdge>;

export const edgeEnds: Record<GraphEdgeKind, { from: readonly GraphNodeKind[]; to: readonly GraphNodeKind[] }> = {
  uses_pattern: { from: ["word", "clip"], to: ["pattern"] },
  contains_char: { from: ["word"], to: ["char"] },
  appears_in_clip: { from: ["word", "char"], to: ["clip"] },
  taught_in_course: { from: ["pattern", "word", "char", "tone_pair", "clip"], to: ["course_lesson"] },
  minimal_pair_of: { from: ["word", "tone_pair"], to: ["word"] },
  builds_on: { from: ["pattern", "word"], to: ["pattern", "word"] },
};

export const LearningGraph = z
  .strictObject({
    version: z.literal(1),
    publishedAt: z.iso.datetime(),
    nodes: z.array(GraphNode),
    edges: z.array(GraphEdge),
  })
  .superRefine((graph, ctx) => {
    const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
    if (nodes.size !== graph.nodes.length) ctx.addIssue({ code: "custom", path: ["nodes"], message: "Duplicate node id" });
    graph.nodes.forEach((node, n) => {
      if (node.id !== `${node.kind}:${nodeRef(node)}`) {
        ctx.addIssue({ code: "custom", path: ["nodes", n, "id"], message: `Expected ${node.kind}:${nodeRef(node)}` });
      }
    });
    const seen = new Set<string>();
    graph.edges.forEach((edge, e) => {
      const key = `${edge.kind} ${edge.from} ${edge.to}`;
      if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["edges", e], message: "Duplicate edge" });
      seen.add(key);
      if (edge.from === edge.to) ctx.addIssue({ code: "custom", path: ["edges", e], message: "Edge points at itself" });
      for (const end of ["from", "to"] as const) {
        const node = nodes.get(edge[end]);
        if (!node) ctx.addIssue({ code: "custom", path: ["edges", e, end], message: "Unknown node" });
        else if (!edgeEnds[edge.kind][end].includes(node.kind)) {
          ctx.addIssue({ code: "custom", path: ["edges", e, end], message: `${edge.kind} cannot use a ${node.kind} here` });
        }
      }
    });
  });
export type LearningGraph = z.infer<typeof LearningGraph>;

export const GraphProgress = z.strictObject({
  node_id: NodeId,
  mastery: NodeMastery,
  updated_at: z.iso.datetime(),
});
export type GraphProgress = z.infer<typeof GraphProgress>;

export const GraphFocusSuggestion = z.strictObject({
  nodeId: NodeId,
  mastery: NodeMastery,
  reason: z.enum(["pinned", "due_review", "almost_mastered", "unlocks_most", "new_pattern"]),
  headline: z.string().min(1).max(200),
  clipIds: z.array(Slug).max(6),
  courseRefs: CourseRefs.optional(),
});
export type GraphFocusSuggestion = z.infer<typeof GraphFocusSuggestion>;
