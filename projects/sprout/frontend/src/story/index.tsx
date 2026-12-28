import { lazy } from "react";
import { LazyBoundary } from "../LazyBoundary";
import type { StoryChapterProps, StoryDoorProps } from "./StoryHome";
import type { StoryStageProps } from "./StoryStage";

const Door = lazy(() => import("./StoryHome").then((module) => ({ default: module.StoryDoor })));
const Chapter = lazy(() => import("./StoryHome").then((module) => ({ default: module.StoryChapter })));
const Stage = lazy(() => import("./StoryStage").then((module) => ({ default: module.StoryStage })));

/** The drawings are large, so Home loads the stories after it has drawn itself. */
export function StoryDoor(props: StoryDoorProps) {
  return (
    <LazyBoundary fallback={<div className="jn-door-wait" aria-hidden="true" />}>
      <Door {...props} />
    </LazyBoundary>
  );
}

export function StoryChapter(props: StoryChapterProps) {
  return (
    <LazyBoundary fallback={null}>
      <Chapter {...props} />
    </LazyBoundary>
  );
}

export function StoryStage(props: StoryStageProps) {
  return (
    <LazyBoundary fallback={null}>
      <Stage {...props} />
    </LazyBoundary>
  );
}
