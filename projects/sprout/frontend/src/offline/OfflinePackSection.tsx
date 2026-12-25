import { useEffect, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Download, Plane, Trash2, X } from "lucide-react";
import type { LaneType } from "../../../src/contracts/watch.ts";
import type { FridgeLibraryItem } from "../api";
import { fetchFridgeJson, fetchOptionalFridgeJson } from "../fridgeData";
import { feedCards } from "../watch/feed";
import { fetchFridgeBlob } from "../watch/fridgeBlob";
import "./offline.css";
import {
  clearOfflinePack,
  DEFAULT_OFFLINE_CLIP_COUNT,
  formatOfflineBytes,
  getOfflineSummary,
  saveOfflineClips,
  subscribeOfflinePack,
  type OfflinePackProgress,
} from "./offlinePack";

export interface OfflinePackSectionProps {
  feedLibrary: FridgeLibraryItem | null;
  lane: LaneType;
  kidsOnly: boolean;
  earBand: number | null;
}

export function OfflinePackSection({ feedLibrary, lane, kidsOnly, earBand }: OfflinePackSectionProps) {
  const [summary, setSummary] = useState(() => getOfflineSummary());
  const [progress, setProgress] = useState<OfflinePackProgress | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setSummary(getOfflineSummary());
    return subscribeOfflinePack(() => setSummary(getOfflineSummary()));
  }, []);

  useEffect(
    () => () => {
      controllerRef.current?.abort();
    },
    [],
  );

  const busy = progress !== null && (progress.phase === "manifests" || progress.phase === "downloading");

  async function handleSave() {
    if (!feedLibrary || busy) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setErrorMessage(null);
    setStatusMessage(null);
    setProgress({
      phase: "manifests",
      completedClips: 0,
      totalClips: DEFAULT_OFFLINE_CLIP_COUNT,
      bytesDownloaded: 0,
      totalStoredBytes: summary.totalBytes,
    });

    try {
      const [{ data }, { FeedManifest }] = await Promise.all([
        fetchFridgeJson<unknown>(feedLibrary.library_id, "feed.json", {
          signal: controller.signal,
          label: feedLibrary.label,
          bypassOfflineCache: true,
        }),
        import("../../../src/contracts/watch.ts"),
      ]);
      const parsed = FeedManifest.safeParse(data);
      if (!parsed.success) {
        throw new Error("Could not read the clip list.");
      }
      const cards = feedCards({ feed: parsed.data, lane, kidsOnly, filter: "all", earBand });
      const result = await saveOfflineClips({
        libraryId: feedLibrary.library_id,
        label: feedLibrary.label,
        cards,
        prefetchedFeed: parsed.data,
        count: DEFAULT_OFFLINE_CLIP_COUNT,
        fetchJson: async <T,>(libId: string, path: string, sig?: AbortSignal) =>
          (await fetchFridgeJson<T>(libId, path, { signal: sig, label: feedLibrary.label, bypassOfflineCache: true })).data,
        fetchOptionalJson: (libId: string, path: string, sig?: AbortSignal) =>
          fetchOptionalFridgeJson(libId, path, { signal: sig, label: feedLibrary.label, bypassOfflineCache: true }),
        fetchBlob: (libId: string, path: string, sig: AbortSignal) =>
          fetchFridgeBlob(libId, path, sig, { label: feedLibrary.label, bypassOfflineCache: true }),
        onProgress: (next) => setProgress(next),
        signal: controller.signal,
      });

      setSummary(result.summary);
      if (result.savedClipIds.length === 0) {
        setStatusMessage("All available clips are already saved offline.");
      } else {
        setStatusMessage(
          `Saved ${result.savedClipIds.length} ${result.savedClipIds.length === 1 ? "clip" : "clips"} · ${formatOfflineBytes(result.bytesDownloaded)}`,
        );
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setStatusMessage("Offline download cancelled.");
      } else {
        setErrorMessage(err instanceof Error ? err.message : "Could not save clips for offline playback.");
      }
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
      setProgress(null);
    }
  }

  function handleCancel() {
    controllerRef.current?.abort();
  }

  async function handleClear() {
    if (busy) return;
    setErrorMessage(null);
    await clearOfflinePack();
    setSummary(getOfflineSummary());
    setStatusMessage("Cleared offline pack.");
  }

  if (!feedLibrary) return null;

  const maxLabel = formatOfflineBytes(summary.maxBytes);
  const usedLabel = formatOfflineBytes(summary.totalBytes);

  return (
    <section className="off-section" aria-label="Offline pack" data-testid="offline-pack-section">
      <div className="off-head">
        <h3 className="off-title">
          <Plane size={16} aria-hidden="true" />
          Offline pack
        </h3>
        <span className="off-usage" data-testid="offline-storage-readout">
          {summary.clipCount} {summary.clipCount === 1 ? "clip" : "clips"} · {usedLabel} / {maxLabel}
        </span>
      </div>
      <p className="off-copy">
        Save the next {DEFAULT_OFFLINE_CLIP_COUNT} unplayed clips for flights or the subway (up to {maxLabel}).
      </p>

      {busy && progress && (
        <div className="off-progress-wrap" role="status" data-testid="offline-progress">
          <div className="off-progress-meta">
            <span>
              {progress.completedClips} / {progress.totalClips} clips · {formatOfflineBytes(progress.bytesDownloaded)}
            </span>
            {progress.activeClipTitle && <span>{progress.activeClipTitle}</span>}
          </div>
          <progress
            className="off-progress"
            value={progress.completedClips}
            max={Math.max(1, progress.totalClips)}
          />
        </div>
      )}

      <div className="off-actions">
        {busy ? (
          <Button className="off-btn" onClick={handleCancel}>
            <X size={16} aria-hidden="true" />
            Cancel
          </Button>
        ) : (
          <Button
            className="off-btn"
            data-primary="true"
            disabled={!summary.supported}
            onClick={() => void handleSave()}
          >
            <Download size={16} aria-hidden="true" />
            Save {DEFAULT_OFFLINE_CLIP_COUNT} clips for offline
          </Button>
        )}
        {summary.totalBytes > 0 && !busy && (
          <Button className="off-btn" onClick={() => void handleClear()}>
            <Trash2 size={16} aria-hidden="true" />
            Clear offline pack ({usedLabel})
          </Button>
        )}
      </div>

      {!summary.supported && (
        <p className="off-status" role="status">Offline storage requires browser Cache API support.</p>
      )}
      {statusMessage && (
        <p className="off-status" role="status">{statusMessage}</p>
      )}
      {errorMessage && (
        <p className="off-status" data-tone="error" role="alert">{errorMessage}</p>
      )}
    </section>
  );
}
