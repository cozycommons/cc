import { lazy } from "react";
import { LazyBoundary } from "../LazyBoundary";
import type { StoryHomeProps } from "./StoryHome";

const Door = lazy(() => import("./StoryHome").then((module) => ({ default: module.StoryDoor })));
const Chapter = lazy(() => import("./StoryHome").then((module) => ({ default: module.StoryChapter })));

/** The drawings are large, so Home loads the stories after it has drawn itself. */
export function StoryDoor(props: StoryHomeProps) {
  return (
    <LazyBoundary fallback={null}>
      <Door {...props} />
    </LazyBoundary>
  );
}

export function StoryChapter(props: StoryHomeProps) {
  return (
    <LazyBoundary fallback={null}>
      <Chapter {...props} />
    </LazyBoundary>
  );
}
