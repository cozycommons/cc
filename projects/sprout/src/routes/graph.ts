import { z } from "zod";
import { coreGraph } from "../../frontend/src/graph/core.ts";
import { FOCUS_LIMIT, raise, recommend, spread, type Evidence } from "../../frontend/src/graph/model.ts";
import { currentNodeId, earlierNodeIds, NodeId, NodeMastery, type GraphProgress } from "../contracts/graph.ts";
import { Lane, lexKeyOf, type LaneType } from "../contracts/watch.ts";
import { DEFAULT_LANGUAGE } from "../languages.ts";
import { ApiError } from "../schemas";
import { json, type SproutStorage, type SqlRow } from "../storage";
import { parseBody, under, type RouteContext, type RouteHandler } from "./context";
import { readUserPrefs, writeUserPrefs } from "./words";

const base = "/api/sprout/graph";

const NodeInput = NodeId.transform(currentNodeId);

const ProgressInput = z.strictObject({ node_id: NodeInput, mastery: NodeMastery });

const FocusInput = z.union([
  z.strictObject({ node_id: NodeInput, focused: z.boolean().optional() }),
  z.strictObject({ node_ids: z.array(NodeInput).max(FOCUS_LIMIT) }),
]);

const eventMastery = { exposed: 0, recognized: 1, spoken: 2, mastered: 3 } as const;
const NodeEventInput = z.strictObject({ node_id: NodeInput, event: z.enum(["exposed", "recognized", "spoken", "mastered"]) });

interface ProgressRow extends SqlRow {
  node_id: string;
  mastery: number;
  updated_at: string;
}

interface KnownRow extends SqlRow {
  lane: LaneType;
  word: string;
  reading: string;
  source: string;
  known_at: string;
}

interface CardRow extends SqlRow {
  lex_key: string;
  reps: number;
  due_at: number;
  seen_at: string;
  spoken_at: string | null;
}

function readEvidence(storage: SproutStorage, userId: string, now: number) {
  const evidence = new Map<string, Evidence>();
  const due = new Set<string>();

  for (const row of storage.query<ProgressRow>("SELECT node_id, mastery, updated_at FROM graph_progress WHERE user_id = ?", userId)) {
    const mastery = NodeMastery.safeParse(row.mastery);
    if (NodeId.safeParse(row.node_id).success && mastery.success) raise(evidence, currentNodeId(row.node_id), mastery.data, row.updated_at);
  }
  for (const row of storage.query<KnownRow>("SELECT * FROM known_words WHERE user_id = ?", userId)) {
    raise(evidence, currentNodeId(`word:${lexKeyOf(row)}`), row.source === "review" ? 3 : 1, row.known_at);
  }

  const cards = storage.query<CardRow>(
    `SELECT source.lex_key, c.reps, c.due_at, COALESCE(c.last_reviewed_at, c.created_at) AS seen_at,
       (SELECT MAX(reviewed_at) FROM review_logs r
        WHERE r.user_id = c.user_id AND r.card_id = c.id AND r.mode = 'speak' AND r.hint = 0 AND r.rating >= 3) AS spoken_at
     FROM (
       SELECT card_id, lane || ':' || word || ':' || reading AS lex_key FROM saved_words WHERE user_id = ?
       UNION SELECT id, source_id FROM ear_cards WHERE user_id = ? AND source_kind = 'watch' AND source_id != ''
     ) source JOIN ear_cards c ON c.user_id = ? AND c.id = source.card_id`,
    userId,
    userId,
    userId,
  );
  for (const card of cards) {
    const id = currentNodeId(`word:${card.lex_key}`);
    raise(evidence, id, card.reps >= 3 ? 3 : card.spoken_at ? 2 : 1, card.seen_at);
    if (card.due_at <= now) due.add(id);
  }

  return { mastery: spread(coreGraph, evidence), due };
}

function primaryLane(storage: SproutStorage, userId: string, requested: string | null): LaneType {
  const stored = storage.query<{ primary_lane: string }>("SELECT primary_lane FROM learner_prefs WHERE user_id = ?", userId)[0];
  return Lane.safeParse(requested ?? stored?.primary_lane).data ?? DEFAULT_LANGUAGE;
}

function snapshot({ storage, userId, url, now }: RouteContext) {
  const { mastery, due } = readEvidence(storage, userId, now());
  const focus = readUserPrefs(storage, userId).focus_node_ids;
  const nodes: GraphProgress[] = [...mastery].map(([node_id, found]) => ({ node_id, ...found }));
  const suggestions = recommend(coreGraph, {
    lane: primaryLane(storage, userId, url.searchParams.get("lane")),
    mastery: (id) => mastery.get(id)?.mastery ?? 0,
    focus,
    due,
  });
  return { nodes, focus_node_ids: focus, due_node_ids: [...due], suggestions };
}

function write(storage: SproutStorage, userId: string, node_id: string, mastery: number, updated_at: string): void {
  for (const earlier of earlierNodeIds(node_id)) storage.query("DELETE FROM graph_progress WHERE user_id = ? AND node_id = ?", userId, earlier);
  storage.query(
    "INSERT OR REPLACE INTO graph_progress (user_id, node_id, mastery, updated_at) VALUES (?, ?, ?, ?)",
    userId,
    node_id,
    mastery,
    updated_at,
  );
}

function effective(storage: SproutStorage, userId: string, node_id: string, now: number): GraphProgress {
  const found = readEvidence(storage, userId, now).mastery.get(node_id);
  return { node_id, mastery: found?.mastery ?? 0, updated_at: found?.updated_at ?? new Date(now).toISOString() };
}

function nextFocus(current: string[], input: z.infer<typeof FocusInput>): string[] {
  if ("node_ids" in input) return [...new Set(input.node_ids)];
  const rest = current.filter((id) => id !== input.node_id);
  const focused = input.focused ?? rest.length === current.length;
  if (!focused) return rest;
  if (rest.length >= FOCUS_LIMIT) throw new ApiError(409, `Focus holds up to ${FOCUS_LIMIT} items. Remove one first.`);
  return rest.length === current.length ? [...current, input.node_id] : current;
}

export const graphRoutes: RouteHandler = async (ctx) => {
  const { request, path, method, userId, storage, now } = ctx;
  if (!under(path, base)) return null;

  if (path === `${base}/progress` && method === "GET") return json(snapshot(ctx));

  if (path === `${base}/progress` && method === "PUT") {
    const { node_id, mastery } = await parseBody(request, ProgressInput);
    write(storage, userId, node_id, mastery, new Date(now()).toISOString());
    return json(effective(storage, userId, node_id, now()));
  }

  if (path === `${base}/node-event` && method === "POST") {
    const { node_id, event } = await parseBody(request, NodeEventInput);
    const current = [node_id, ...earlierNodeIds(node_id)].flatMap((id) =>
      storage.query<ProgressRow>("SELECT mastery FROM graph_progress WHERE user_id = ? AND node_id = ?", userId, id).map((row) => row.mastery));
    write(storage, userId, node_id, Math.max(0, ...current, eventMastery[event]), new Date(now()).toISOString());
    return json(effective(storage, userId, node_id, now()));
  }

  if (path === `${base}/focus` && method === "GET") return json({ suggestions: snapshot(ctx).suggestions });

  if (path === `${base}/focus` && method === "POST") {
    const input = await parseBody(request, FocusInput);
    writeUserPrefs(storage, userId, { focus_node_ids: nextFocus(readUserPrefs(storage, userId).focus_node_ids, input) }, now());
    const { focus_node_ids, suggestions } = snapshot(ctx);
    return json({ focus_node_ids, suggestions });
  }

  return null;
};
