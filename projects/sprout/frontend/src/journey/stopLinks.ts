import type { CourseRef, FeedManifest } from "../../../src/contracts/watch.ts";
import type { StarterLanguage } from "../languages";
import { coursesOf, uniqueCourses, type Graph } from "../graph/model";
import { minutes, shortCourse, type CourseModel } from "../original/courses";
import type { ClipFocus } from "../shell";
import type { Stop } from "./stops";

export interface StopClipLink {
  focus: ClipFocus;
  title: string;
  showTitle: string;
  durationSec?: number;
  note?: string;
  posterPath?: string;
}

export interface StopCourseLink {
  ref: CourseRef;
  title: string;
  courseTitle?: string;
  done: boolean;
  minutes?: number;
}

export interface StopLinks {
  clips: StopClipLink[];
  courses: StopCourseLink[];
}

export function formatTimestamp(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function patternIdsOf(nodes: readonly string[]): string[] {
  return nodes.flatMap((id) => (id.startsWith("pattern:") ? [id.slice("pattern:".length)] : []));
}

export function coursesForNodes(
  graph: Graph | null,
  nodes: readonly string[],
  options: {
    models?: readonly CourseModel[];
    completedIds?: ReadonlySet<string>;
  } = {},
): StopCourseLink[] {
  const refs = uniqueCourses(graph ? coursesOf(graph, nodes) : []);
  const models = options.models ?? [];
  return refs.map((ref) => {
    const matchedModel =
      models.find(
        (model) =>
          model.course.fridgeLabel === ref.libraryLabel &&
          model.course.lessons.some((lesson) => lesson.id === ref.lessonId),
      ) ?? models.find((model) => model.course.lessons.some((lesson) => lesson.id === ref.lessonId));
    const lesson = matchedModel?.course.lessons.find((item) => item.id === ref.lessonId);
    const done = Boolean(options.completedIds?.has(ref.lessonId) || matchedModel?.done.get(ref.lessonId));
    return {
      ref,
      title: ref.title || lesson?.title || "Course lesson",
      courseTitle: matchedModel ? shortCourse(matchedModel.course.title) : undefined,
      done,
      minutes: lesson ? (minutes(lesson) ?? undefined) : undefined,
    };
  });
}

export function clipsForNodes(
  nodes: readonly string[],
  options: {
    lane: StarterLanguage;
    feed?: FeedManifest | null;
    graph?: Graph | null;
    kidsOnly?: boolean;
  },
): StopClipLink[] {
  const { lane, feed, graph, kidsOnly = false } = options;
  const patternIds = patternIdsOf(nodes);
  const nodeSet = new Set(nodes);
  const links: StopClipLink[] = [];
  const seen = new Set<string>();

  if (feed) {
    const inScope = new Map(
      feed.clips.filter((clip) => clip.lane === lane && (!kidsOnly || clip.kidSafe)).map((clip) => [clip.clipId, clip]),
    );
    const moments = feed.gluePacks
      .flatMap((pack) => pack.moments)
      .filter(({ patternId, clipId }) => patternIds.includes(patternId) && inScope.has(clipId))
      .sort((a, b) => b.interestScore - a.interestScore);

    for (const moment of moments) {
      if (seen.has(moment.clipId)) continue;
      const clip = inScope.get(moment.clipId);
      if (!clip) continue;
      seen.add(moment.clipId);
      links.push({
        focus: { clipId: moment.clipId, lineId: moment.lineId, patternId: moment.patternId },
        title: clip.title,
        showTitle: clip.show.title,
        durationSec: Math.max(1, Math.round(clip.durationMs / 1000)),
        note: moment.note,
        posterPath: clip.posterPath,
      });
    }

    for (const clip of inScope.values()) {
      if (seen.has(clip.clipId)) continue;
      const patternId = patternIds.find((id) => clip.patternTags.includes(id));
      if (!patternId) continue;
      seen.add(clip.clipId);
      links.push({
        focus: { clipId: clip.clipId, patternId },
        title: clip.title,
        showTitle: clip.show.title,
        durationSec: Math.max(1, Math.round(clip.durationMs / 1000)),
        posterPath: clip.posterPath,
      });
    }

    if (graph) {
      for (const edge of graph.edges) {
        if (edge.kind !== "appears_in_clip" || !nodeSet.has(edge.from) || !edge.to.startsWith("clip:")) continue;
        const clipId = edge.to.slice("clip:".length);
        if (seen.has(clipId)) continue;
        const clip = inScope.get(clipId);
        if (!clip) continue;
        seen.add(clipId);
        links.push({
          focus: { clipId },
          title: clip.title,
          showTitle: clip.show.title,
          durationSec: Math.max(1, Math.round(clip.durationMs / 1000)),
          posterPath: clip.posterPath,
        });
      }
    }
    return links;
  }

  const clipNodes = new Map(
    (graph?.nodes ?? []).flatMap((node) =>
      node.kind === "clip" && node.lane === lane ? [[node.clipId, node] as const] : [],
    ),
  );

  if (graph) {
    for (const edge of graph.edges) {
      let clipId: string | null = null;
      let patternId: string | undefined;
      if (edge.kind === "uses_pattern" && edge.from.startsWith("clip:") && nodeSet.has(edge.to)) {
        clipId = edge.from.slice("clip:".length);
        if (edge.to.startsWith("pattern:")) patternId = edge.to.slice("pattern:".length);
      } else if (edge.kind === "appears_in_clip" && nodeSet.has(edge.from) && edge.to.startsWith("clip:")) {
        clipId = edge.to.slice("clip:".length);
      }
      if (!clipId || seen.has(clipId)) continue;
      const node = clipNodes.get(clipId);
      if (!node) continue;
      seen.add(clipId);
      links.push({
        focus: patternId ? { clipId, patternId } : { clipId },
        title: node.label,
        showTitle: node.gloss,
      });
    }
  }

  return links;
}

export function stopLinksFor(
  stop: Stop,
  lane: StarterLanguage,
  options: {
    graph?: Graph | null;
    feed?: FeedManifest | null;
    kidsOnly?: boolean;
    models?: readonly CourseModel[];
    completedIds?: ReadonlySet<string>;
  } = {},
): StopLinks {
  const nodes = stop[lane].nodes;
  return {
    clips: clipsForNodes(nodes, {
      lane,
      feed: options.feed,
      graph: options.graph,
      kidsOnly: options.kidsOnly,
    }),
    courses: coursesForNodes(options.graph ?? null, nodes, {
      models: options.models,
      completedIds: options.completedIds,
    }),
  };
}
