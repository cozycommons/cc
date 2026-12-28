import { useEffect, useMemo, useState } from "react";
import { LearningGraph, type GraphEdge, type GraphNode } from "../../../src/contracts/graph.ts";
import { BitesManifest, FeedManifest, type BiteItem } from "../../../src/contracts/watch.ts";
import { fetchFridgeJson, fetchOptionalFridgeJson } from "../fridgeData";
import { keptJson } from "../fridgeKeep";
import { coreGraph } from "./core";
import { mergeGraphs, type Graph } from "./model";

export interface Published {
  graph: Graph;
  feed: FeedManifest | null;
  bites: BiteItem[];
  failed: boolean;
}

const LIMITS = { maxAttempts: 6, maxMs: 20_000 };
const nothing: Published = { graph: coreGraph, feed: null, bites: [], failed: false };
const loads = new Map<string, Promise<Published>>();

export function graphFromFeed(feed: FeedManifest): Graph {
  const nodes: GraphNode[] = feed.patterns.map(({ id, lane, label, reading, gloss, courseRefs }) => ({
    id: `pattern:${id}`,
    kind: "pattern",
    lane,
    label,
    reading,
    gloss: gloss.slice(0, 300),
    patternId: id,
    ...(courseRefs ? { courseRefs } : {}),
  }));
  const edges: GraphEdge[] = [];
  for (const clip of feed.clips) {
    const { clipId, lane, title, show, courseRefs } = clip;
    nodes.push({
      id: `clip:${clipId}`,
      kind: "clip",
      lane,
      label: title,
      gloss: show.title,
      clipId,
      ...(courseRefs ? { courseRefs } : {}),
    });
    for (const tag of clip.patternTags) edges.push({ kind: "uses_pattern", from: `clip:${clipId}`, to: `pattern:${tag}` });
  }
  return { nodes, edges };
}

async function load(libraryId: string): Promise<Published> {
  const optional = (path: string) => keptJson(libraryId, path, () => fetchOptionalFridgeJson(libraryId, path, LIMITS));
  const [feedResult, graphResult, bitesResult] = await Promise.allSettled([
    keptJson(libraryId, "feed.json", async () => (await fetchFridgeJson<unknown>(libraryId, "feed.json", LIMITS)).data).then(
      (data) => FeedManifest.parse(data),
    ),
    optional("graph.json").then((data) => (data === null ? null : LearningGraph.parse(data))),
    optional("bites.json").then((data) => (data === null ? [] : BitesManifest.parse(data).bites)),
  ]);
  const feed = feedResult.status === "fulfilled" ? feedResult.value : null;
  const published = graphResult.status === "fulfilled" ? graphResult.value : null;
  return {
    graph: mergeGraphs(coreGraph, ...(feed ? [graphFromFeed(feed)] : []), ...(published ? [published] : [])),
    feed,
    bites: bitesResult.status === "fulfilled" ? bitesResult.value : [],
    failed: feed === null || graphResult.status === "rejected" || bitesResult.status === "rejected",
  };
}

export function loadPublished(libraryId: string): Promise<Published> {
  const held = loads.get(libraryId);
  if (held) return held;
  const loading = load(libraryId);
  loads.set(libraryId, loading);
  void loading.then(({ failed }) => {
    if (failed && loads.get(libraryId) === loading) loads.delete(libraryId);
  });
  return loading;
}

export function clearPublished(): void {
  loads.clear();
}

/** `undefined` means the list of libraries has not arrived yet. */
export function usePublished(libraryId: string | null | undefined) {
  const [loaded, setLoaded] = useState<{ libraryId: string; published: Published } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!libraryId) return;
    let active = true;
    void loadPublished(libraryId).then((published) => {
      if (active) setLoaded({ libraryId, published });
    });
    return () => {
      active = false;
    };
  }, [libraryId, attempt]);

  const current = libraryId === null ? nothing : loaded && loaded.libraryId === libraryId ? loaded.published : null;
  return useMemo(
    () => ({
      published: current ?? nothing,
      ready: current !== null,
      retry: () => {
        setLoaded(null);
        setAttempt((count) => count + 1);
      },
    }),
    [current],
  );
}
