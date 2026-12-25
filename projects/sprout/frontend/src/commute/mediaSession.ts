import type { LaneType } from "../../../src/contracts/watch.ts";
import type { CommuteTrack } from "./queue";

export interface MediaSessionActions {
  play: () => void;
  pause: () => void;
  next: () => void;
  previous: () => void;
  stop?: () => void;
}

export interface MediaSessionBridge {
  readonly supported: boolean;
  update: (track: CommuteTrack | null, playbackState: MediaSessionPlaybackState) => void;
  dispose: () => void;
}

export function artistForLane(lane: LaneType): string {
  return lane === "cantonese" ? "Sprout · Cantonese" : "Sprout · Mandarin";
}

export function titleForTrack(track: Pick<CommuteTrack, "text" | "english">): string {
  return track.english ? `${track.text} — ${track.english}` : track.text;
}

function setHandlerSafely(
  session: MediaSession,
  action: MediaSessionAction,
  handler: MediaSessionActionHandler | null,
): void {
  try {
    session.setActionHandler(action, handler);
  } catch {
    // Unsupported MediaSession actions throw TypeError in some browsers.
  }
}

export function registerMediaSession(
  actions: MediaSessionActions,
  targetNavigator: Navigator | undefined = typeof navigator !== "undefined" ? navigator : undefined,
): MediaSessionBridge {
  const session = targetNavigator?.mediaSession;
  if (!session) {
    return {
      supported: false,
      update: () => {},
      dispose: () => {},
    };
  }

  const registered: MediaSessionAction[] = ["play", "pause", "nexttrack", "previoustrack", "stop"];
  setHandlerSafely(session, "play", () => actions.play());
  setHandlerSafely(session, "pause", () => actions.pause());
  setHandlerSafely(session, "nexttrack", () => actions.next());
  setHandlerSafely(session, "previoustrack", () => actions.previous());
  setHandlerSafely(session, "stop", () => (actions.stop ?? actions.pause)());

  let disposed = false;

  return {
    supported: true,
    update(track, playbackState) {
      if (disposed) return;
      try {
        session.playbackState = playbackState;
      } catch {
        // Some runtimes expose playbackState as read-only.
      }
      if (!track) {
        try {
          session.metadata = null;
        } catch {
          // Ignore metadata assignment errors.
        }
        return;
      }
      const init: MediaMetadataInit = {
        title: titleForTrack(track),
        artist: artistForLane(track.lane),
        album: "Commute Audio",
      };
      try {
        session.metadata =
          typeof MediaMetadata !== "undefined" ? new MediaMetadata(init) : (init as unknown as MediaMetadata);
      } catch {
        // Ignore metadata errors on non-standard implementations.
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const action of registered) {
        setHandlerSafely(session, action, null);
      }
      try {
        session.metadata = null;
        session.playbackState = "none";
      } catch {
        // Ignore cleanup errors.
      }
    },
  };
}
