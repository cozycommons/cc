import { lazy, useEffect, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Plus } from "lucide-react";
import { FeedManifest } from "../../../src/contracts/watch.ts";
import type { FridgeLibraryItem, LevelProfile } from "../api";
import { companionOf } from "../Avatar";
import { Critter } from "../critters/Critter";
import { fetchFridgeJson } from "../fridgeData";
import { LazyBoundary } from "../LazyBoundary";
import type { ClipFocus, ShellProps } from "../shell";
import "./watch.css";
import { WatchFeed } from "./WatchFeed";

const AddUrlDialog = lazy(() => import("./AddUrlDialog").then((module) => ({ default: module.AddUrlDialog })));

export interface WatchViewProps extends ShellProps {
  active: boolean;
  feedLibrary: FridgeLibraryItem | null;
  level: LevelProfile | null;
  focus: ClipFocus | null;
  onOpenDisplay: () => void;
  onOpenCourses: () => void;
}

type FeedState =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "ready"; libraryId: string; feed: FeedManifest; baseUrl: string };

export function WatchView({ feedLibrary, level, ...props }: WatchViewProps) {
  const [state, setState] = useState<FeedState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [addUrlOpen, setAddUrlOpen] = useState(false);
  const addUrlMounted = useRef(false);
  if (addUrlOpen) addUrlMounted.current = true;
  const libraryId = feedLibrary?.library_id;

  useEffect(() => {
    if (!libraryId) return;
    const controller = new AbortController();
    setState({ kind: "loading" });
    fetchFridgeJson<unknown>(libraryId, "feed.json", { signal: controller.signal }).then(
      ({ data, baseUrl }) => {
        if (controller.signal.aborted) return;
        const feed = FeedManifest.safeParse(data);
        setState(feed.success ? { kind: "ready", libraryId, feed: feed.data, baseUrl } : { kind: "failed" });
      },
      () => {
        if (!controller.signal.aborted) setState({ kind: "failed" });
      },
    );
    return () => controller.abort();
  }, [libraryId, attempt]);

  const addDialog = addUrlMounted.current && (
    <LazyBoundary fallback={null}>
      <AddUrlDialog
        open={addUrlOpen}
        surface="theater"
        defaultLane={props.lane}
        defaultKidSafe={props.prefs.audience_preset === "kids"}
        userId={props.userId}
        onOpenChange={setAddUrlOpen}
      />
    </LazyBoundary>
  );

  const openAddUrl = () => setAddUrlOpen(true);

  if (!feedLibrary) {
    return (
      <>
        <section className="sf-empty" aria-labelledby="watch-heading">
          <span><Critter id={companionOf(props.prefs)} mood="check" /></span>
          <h1 id="watch-heading">No clips yet</h1>
          <p>Short clips from real shows will play here. Your courses are ready now.</p>
          <div className="wt-empty-actions">
            <Button className="sf-btn" onClick={props.onOpenCourses}>Open your courses</Button>
            <Button className="wt-add-clip wt-add-clip--empty" onClick={openAddUrl}>
              <Plus size={16} aria-hidden="true" />
              <span>Add clip</span>
            </Button>
          </div>
        </section>
        {addDialog}
      </>
    );
  }
  if (state.kind === "failed") {
    return (
      <>
        <section className="sf-empty" aria-labelledby="watch-heading">
          <span><Critter id={companionOf(props.prefs)} mood="check" /></span>
          <h1 id="watch-heading">Your clips did not load</h1>
          <div className="wt-empty-actions">
            <Button className="sf-btn" onClick={() => setAttempt((count) => count + 1)}>Try again</Button>
            <Button className="wt-add-clip wt-add-clip--empty" onClick={openAddUrl}>
              <Plus size={16} aria-hidden="true" />
              <span>Add clip</span>
            </Button>
          </div>
        </section>
        {addDialog}
      </>
    );
  }
  if (state.kind === "loading" || state.libraryId !== feedLibrary.library_id) {
    return (
      <>
        <p className="sf-loading" role="status">Loading clips</p>
        {addDialog}
      </>
    );
  }
  return (
    <>
      <WatchFeed
        key={state.libraryId}
        {...props}
        feed={state.feed}
        baseUrl={state.baseUrl}
        libraryId={state.libraryId}
        libraryLabel={feedLibrary.label}
        earBand={level?.ear_band ?? null}
        suspended={addUrlOpen}
        onOpenAddUrl={openAddUrl}
      />
      {addDialog}
    </>
  );
}
