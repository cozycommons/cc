import type { GraphNode } from "../../../src/contracts/graph.ts";
import type { CourseRef, FeedManifest } from "../../../src/contracts/watch.ts";
import type { ClipFocus, ShadowRequest } from "../shell";
import { syllablesOf as spokenSyllables } from "../words/syllables";
import { patternNotes } from "./core";
import { courseRefsOf, neighbors, uniqueCourses, type ViewGraph } from "./model";

export interface FocusClipStep {
  kind: "clip";
  id: string;
  nodeId: string;
  patternId?: string;
  clipId: string;
  lineId?: string;
  title: string;
  label: string;
  note?: string;
  estSeconds: number;
}

export interface FocusSayStep {
  kind: "say";
  id: string;
  nodeId: string;
  label: string;
  reading: string;
  gloss: string;
  request: ShadowRequest;
  estSeconds: number;
}

export type FocusPlaylistStep = FocusClipStep | FocusSayStep;

export interface FocusPlaylist {
  source: "focus" | "recommended";
  nodeIds: string[];
  patternIds: string[];
  steps: FocusPlaylistStep[];
  clipSteps: FocusClipStep[];
  saySteps: FocusSayStep[];
  estSeconds: number;
  estMinutes: number;
  watchFocus: ClipFocus | null;
}

export interface BuildFocusPlaylistInput {
  view: ViewGraph;
  feed: FeedManifest | null;
  nodeIds: readonly string[];
  source: "focus" | "recommended";
  kidsOnly?: boolean;
  maxSeconds?: number;
}

const DEFAULT_CLIP_SECONDS = 15;
const SAY_STEP_SECONDS = 25;
export const QUICK_FOCUS_SECONDS = 180;

function lessonsFor(node: GraphNode, view: ViewGraph, feed: FeedManifest | null): CourseRef[] {
  const pattern = node.kind === "pattern" ? feed?.patterns.find((entry) => entry.id === node.patternId) : undefined;
  return uniqueCourses([
    ...(node.kind === "course_lesson" ? [node.course] : []),
    ...courseRefsOf(view, node.id),
    ...(pattern?.courseRefs ?? []),
  ]);
}

export function sayRequestForNode(
  node: GraphNode,
  view: ViewGraph,
  feed: FeedManifest | null,
): { label: string; reading: string; gloss: string; request: ShadowRequest } | null {
  if (node.kind === "word" || node.kind === "pattern") {
    const example = patternNotes.get(node.id)?.example;
    const line =
      node.label.includes("…") && example
        ? example
        : { text: node.label, reading: node.reading, english: node.gloss };
    const syllables = spokenSyllables(node.lane, line.text, line.reading);
    if (!syllables) return null;
    return {
      label: line.text,
      reading: line.reading,
      gloss: line.english,
      request: {
        lane: node.lane,
        text: line.text,
        english: line.english,
        syllables: syllables.map((syllable) => ({ ...syllable, asrOk: true })),
        audio: null,
        f0: null,
        courseRefs: lessonsFor(node, view, feed),
        nodeIds: [node.id],
      },
    };
  }

  if (node.kind === "tone_pair") {
    const linkedWord = neighbors(view, node.id).find((other) => other.kind === "word");
    if (linkedWord) return sayRequestForNode(linkedWord, view, feed);
  }

  return null;
}

function patternIdsForNode(node: GraphNode, view: ViewGraph): string[] {
  if (node.kind === "pattern") return [node.patternId];
  return neighbors(view, node.id).flatMap((other) => (other.kind === "pattern" ? [other.patternId] : []));
}

function bestClipForNode(
  node: GraphNode,
  view: ViewGraph,
  feed: FeedManifest | null,
  kidsOnly: boolean,
  usedClipIds: ReadonlySet<string>,
): FocusClipStep | null {
  const patternIds = patternIdsForNode(node, view);
  if (feed) {
    const playableClips = new Map(
      feed.clips
        .filter((clip) => (!kidsOnly || clip.kidSafe) && !usedClipIds.has(clip.clipId))
        .map((clip) => [clip.clipId, clip]),
    );

    if (patternIds.length > 0) {
      const moments = feed.gluePacks
        .flatMap((pack) => pack.moments)
        .filter((moment) => patternIds.includes(moment.patternId) && playableClips.has(moment.clipId))
        .sort((a, b) => b.interestScore - a.interestScore);

      if (moments.length > 0) {
        const best = moments[0];
        const card = playableClips.get(best.clipId)!;
        return {
          kind: "clip",
          id: `clip:${node.id}:${card.clipId}`,
          nodeId: node.id,
          patternId: best.patternId,
          clipId: card.clipId,
          lineId: best.lineId,
          title: card.title,
          label: node.label,
          note: best.note || card.show.title,
          estSeconds: Math.max(10, Math.round(card.durationMs / 1000)),
        };
      }

      for (const patternId of patternIds) {
        const card = [...playableClips.values()].find((clip) => clip.patternTags.includes(patternId));
        if (card) {
          return {
            kind: "clip",
            id: `clip:${node.id}:${card.clipId}`,
            nodeId: node.id,
            patternId,
            clipId: card.clipId,
            title: card.title,
            label: node.label,
            note: card.show.title,
            estSeconds: Math.max(10, Math.round(card.durationMs / 1000)),
          };
        }
      }
    }

    const linkedClipNode = neighbors(view, node.id).find(
      (other) => other.kind === "clip" && playableClips.has(other.clipId),
    );
    if (linkedClipNode && linkedClipNode.kind === "clip") {
      const card = playableClips.get(linkedClipNode.clipId)!;
      return {
        kind: "clip",
        id: `clip:${node.id}:${card.clipId}`,
        nodeId: node.id,
        patternId: patternIds[0],
        clipId: card.clipId,
        title: card.title,
        label: node.label,
        note: card.show.title,
        estSeconds: Math.max(10, Math.round(card.durationMs / 1000)),
      };
    }
    return null;
  }

  const clipNode =
    node.kind === "clip"
      ? node
      : neighbors(view, node.id).find((other) => other.kind === "clip" && !usedClipIds.has(other.clipId));
  if (clipNode && clipNode.kind === "clip" && !usedClipIds.has(clipNode.clipId)) {
    return {
      kind: "clip",
      id: `clip:${node.id}:${clipNode.clipId}`,
      nodeId: node.id,
      patternId: patternIds[0],
      clipId: clipNode.clipId,
      title: clipNode.label,
      label: node.label,
      note: clipNode.gloss,
      estSeconds: DEFAULT_CLIP_SECONDS,
    };
  }
  return null;
}

export function laneFocusIds(view: ViewGraph, focusIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const rawId of focusIds) {
    const id = view.twins.get(rawId) ?? rawId;
    if (seen.has(id) || !view.nodes.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export function buildFocusPlaylist({
  view,
  feed,
  nodeIds,
  source,
  kidsOnly = false,
  maxSeconds,
}: BuildFocusPlaylistInput): FocusPlaylist {
  const canonicalIds = laneFocusIds(view, nodeIds);
  const includedNodeIds: string[] = [];
  const patternIdSet = new Set<string>();
  const usedClipIds = new Set<string>();
  const steps: FocusPlaylistStep[] = [];
  const clipSteps: FocusClipStep[] = [];
  const saySteps: FocusSayStep[] = [];
  let totalSeconds = 0;

  for (const nodeId of canonicalIds) {
    const node = view.nodes.get(nodeId);
    if (!node) continue;

    const clipStep = bestClipForNode(node, view, feed, kidsOnly, usedClipIds);
    const sayBuilt = sayRequestForNode(node, view, feed);
    const sayStep: FocusSayStep | null = sayBuilt
      ? {
          kind: "say",
          id: `say:${node.id}`,
          nodeId: node.id,
          label: sayBuilt.label,
          reading: sayBuilt.reading,
          gloss: sayBuilt.gloss,
          request: sayBuilt.request,
          estSeconds: SAY_STEP_SECONDS,
        }
      : null;

    const nodeSeconds = (clipStep?.estSeconds ?? 0) + (sayStep?.estSeconds ?? 0);
    if (nodeSeconds === 0) continue;
    if (maxSeconds !== undefined && steps.length > 0 && totalSeconds + nodeSeconds > maxSeconds) {
      break;
    }

    includedNodeIds.push(node.id);
    for (const patternId of patternIdsForNode(node, view)) patternIdSet.add(patternId);

    if (clipStep) {
      usedClipIds.add(clipStep.clipId);
      clipSteps.push(clipStep);
      steps.push(clipStep);
    }
    if (sayStep) {
      saySteps.push(sayStep);
      steps.push(sayStep);
    }
    totalSeconds += nodeSeconds;
  }

  const patternIds = [...patternIdSet];
  const filterLabel =
    source === "focus" ? `My Focus (${includedNodeIds.length})` : "3-min Focus";
  const firstClip = clipSteps[0];
  const watchFocus: ClipFocus | null = firstClip
    ? {
        clipId: firstClip.clipId,
        ...(firstClip.lineId ? { lineId: firstClip.lineId } : {}),
        ...(firstClip.patternId ?? patternIds[0] ? { patternId: firstClip.patternId ?? patternIds[0] } : {}),
        ...(patternIds.length > 0 ? { patternIds } : {}),
        filterLabel,
      }
    : null;

  return {
    source,
    nodeIds: includedNodeIds,
    patternIds,
    steps,
    clipSteps,
    saySteps,
    estSeconds: totalSeconds,
    estMinutes: totalSeconds === 0 ? 0 : Math.max(1, Math.round(totalSeconds / 60)),
    watchFocus,
  };
}

export function buildQuickFocusPlaylist(input: Omit<BuildFocusPlaylistInput, "source" | "maxSeconds">): FocusPlaylist {
  return buildFocusPlaylist({
    ...input,
    source: "recommended",
    maxSeconds: QUICK_FOCUS_SECONDS,
  });
}
