import { useEffect, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { FeedManifest } from "../../../src/contracts/watch.ts";
import type { FridgeLibraryItem, LevelProfile } from "../api";
import { companionOf } from "../Avatar";
import { Critter } from "../critters/Critter";
import { fetchFridgeJson } from "../fridgeData";
import { registerOfflineLibrary } from "../offline/offlinePack";
import type { ClipFocus, ShellProps } from "../shell";
import "./watch.css";
import { WatchFeed } from "./WatchFeed";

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
  const libraryId = feedLibrary?.library_id;
  const libraryLabel = feedLibrary?.label;

  useEffect(() => {
    if (!libraryId || !libraryLabel) return;
    registerOfflineLibrary(libraryId, libraryLabel);
    const controller = new AbortController();
    setState({ kind: "loading" });
    fetchFridgeJson<unknown>(libraryId, "feed.json", { signal: controller.signal, label: libraryLabel }).then(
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
  }, [libraryId, libraryLabel, attempt]);

  if (!feedLibrary) {
    return (
      <section className="sf-empty" aria-labelledby="watch-heading">
        <span><Critter id={companionOf(props.prefs)} mood="check" /></span>
        <h1 id="watch-heading">No clips yet</h1>
        <p>Short clips from real shows will play here. Your courses are ready now.</p>
        <Button className="sf-btn" onClick={props.onOpenCourses}>Open your courses</Button>
      </section>
    );
  }
  if (state.kind === "failed") {
    return (
      <section className="sf-empty" aria-labelledby="watch-heading">
        <span><Critter id={companionOf(props.prefs)} mood="check" /></span>
        <h1 id="watch-heading">Your clips did not load</h1>
        <Button className="sf-btn" onClick={() => setAttempt((count) => count + 1)}>Try again</Button>
      </section>
    );
  }
  if (state.kind === "loading" || state.libraryId !== feedLibrary.library_id) {
    return <p className="sf-loading" role="status">Loading clips</p>;
  }
  return (
    <WatchFeed
      key={state.libraryId}
      {...props}
      feed={state.feed}
      baseUrl={state.baseUrl}
      libraryId={state.libraryId}
      libraryLabel={feedLibrary.label}
      earBand={level?.ear_band ?? null}
    />
  );
}
