import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import { Check, Clipboard, Copy, ListPlus, Trash2, X } from "lucide-react";
import type { LaneType } from "../../../src/contracts/watch.ts";
import { Surface } from "../theme/Surface";
import type { SurfaceName } from "../tone/palette";
import {
  buildBatchCommands,
  buildIngestCommand,
  enqueueClip,
  loadIngestQueue,
  parseVideoUrl,
  platformLabel,
  removeQueuedClip,
  sanitizeCreator,
  saveIngestQueue,
  type QueuedClip,
} from "./addUrl";
import "./addUrl.css";

export interface AddUrlDialogProps {
  open: boolean;
  surface: SurfaceName;
  defaultLane: LaneType;
  defaultKidSafe: boolean;
  userId: string | null;
  onOpenChange: (open: boolean) => void;
}

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback.
    }
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function AddUrlDialog({
  open,
  surface,
  defaultLane,
  defaultKidSafe,
  userId,
  onOpenChange,
}: AddUrlDialogProps) {
  const urlId = useId();
  const creatorId = useId();
  const kidSafeId = useId();
  const [rawUrl, setRawUrl] = useState("");
  const [lane, setLane] = useState<LaneType>(defaultLane);
  const [creator, setCreator] = useState("");
  const [creatorTouched, setCreatorTouched] = useState(false);
  const [kidSafe, setKidSafe] = useState(defaultKidSafe);
  const [queue, setQueue] = useState<QueuedClip[]>(() => loadIngestQueue(userId));
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const copiedTimer = useRef(0);

  useEffect(() => {
    setQueue(loadIngestQueue(userId));
  }, [userId]);

  useEffect(() => {
    if (!open) return;
    setLane(defaultLane);
    setKidSafe(defaultKidSafe);
    setQueue(loadIngestQueue(userId));
    setStatus(null);
  }, [open, defaultLane, defaultKidSafe, userId]);

  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);

  const parsed = useMemo(() => (rawUrl.trim() ? parseVideoUrl(rawUrl) : null), [rawUrl]);
  const valid = parsed?.ok ? parsed.value : null;
  const effectiveCreator = creatorTouched ? creator : creator || valid?.suggestedCreator || "";

  const command = useMemo(
    () =>
      valid
        ? buildIngestCommand({
            url: valid.url,
            lane,
            creator: effectiveCreator,
            kidSafe,
          })
        : null,
    [valid, lane, effectiveCreator, kidSafe],
  );

  function flashCopied(tag: string, message: string) {
    setCopiedId(tag);
    setStatus(message);
    window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopiedId(null), 2000);
  }

  async function handleCopy(tag: string, text: string, label: string) {
    const ok = await copyText(text);
    if (ok) flashCopied(tag, label);
    else setStatus("Could not copy automatically. Select the command to copy.");
  }

  async function handlePaste() {
    if (!navigator.clipboard?.readText) return;
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) {
        setRawUrl(text);
        setStatus(null);
      }
    } catch {
      setStatus("Paste directly into the link box.");
    }
  }

  function handleSaveToQueue() {
    if (!valid) return;
    const next = enqueueClip(queue, {
      url: valid.url,
      platform: valid.platform,
      lane,
      creator: sanitizeCreator(effectiveCreator),
      kidSafe,
    });
    setQueue(next);
    saveIngestQueue(userId, next);
    setRawUrl("");
    setCreator("");
    setCreatorTouched(false);
    setStatus("Saved to your To ingest queue.");
  }

  function handleRemove(id: string) {
    const next = removeQueuedClip(queue, id);
    setQueue(next);
    saveIngestQueue(userId, next);
  }

  function handleClear() {
    setQueue([]);
    saveIngestQueue(userId, []);
    setStatus("Cleared your To ingest queue.");
  }

  const canReadClipboard = typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop className="sf-scrim" />
      <DialogContent className="sf-sheet au-sheet">
        <Surface name={surface} className="sf-sheet-body au-body">
          <div className="sf-sheet-head">
            <DialogTitle>Add video URL</DialogTitle>
            <DialogClose className="sf-icon-btn" aria-label="Close add video dialog">
              <X size={20} aria-hidden="true" />
            </DialogClose>
          </div>

          <DialogDescription className="au-lead">
            Paste a TikTok or YouTube link to generate an ingest command or save it to your queue for later.
          </DialogDescription>

          <div className="au-field">
            <label htmlFor={urlId}>Video link</label>
            <div className="au-url-row">
              <input
                id={urlId}
                className="au-input"
                type="url"
                inputMode="url"
                placeholder="https://www.tiktok.com/@name/video/... or youtube.com/shorts/..."
                value={rawUrl}
                aria-invalid={parsed !== null && !parsed.ok}
                onChange={(event) => {
                  setRawUrl(event.target.value);
                  setStatus(null);
                }}
              />
              {canReadClipboard && (
                <Button className="au-paste" aria-label="Paste link" onClick={() => void handlePaste()}>
                  <Clipboard size={16} aria-hidden="true" />
                  <span>Paste</span>
                </Button>
              )}
            </div>
            {parsed && !parsed.ok && (
              <p className="au-error" role="alert">{parsed.error}</p>
            )}
            {valid && (
              <p className="au-valid">
                <span className="au-chip">{platformLabel(valid.platform)}</span>
                <span className="au-clean-url">{valid.url}</span>
              </p>
            )}
          </div>

          <div className="au-options">
            <SegmentedControl
              className="sf-seg"
              aria-label="Clip language"
              value={lane}
              onValueChange={(value) => {
                if (value === "cantonese" || value === "mandarin") setLane(value);
              }}
            >
              <SegmentedControlItem value="cantonese">Cantonese</SegmentedControlItem>
              <SegmentedControlItem value="mandarin">Mandarin</SegmentedControlItem>
            </SegmentedControl>

            <div className="au-field">
              <label htmlFor={creatorId}>Creator label (optional)</label>
              <input
                id={creatorId}
                className="au-input"
                type="text"
                maxLength={80}
                placeholder="@creator or channel name"
                value={effectiveCreator}
                onChange={(event) => {
                  setCreatorTouched(true);
                  setCreator(event.target.value);
                }}
              />
            </div>

            <div className="sf-setting">
              <label htmlFor={kidSafeId}>Kid-safe</label>
              <Switch id={kidSafeId} className="sf-switch" checked={kidSafe} onCheckedChange={setKidSafe}>
                <SwitchThumb className="sf-switch-thumb" />
              </Switch>
            </div>
          </div>

          {command && (
            <div className="au-cmd-card">
              <pre className="au-cmd" data-testid="ingest-command"><code>{command}</code></pre>
              <div className="au-cmd-actions">
                <Button
                  className="sf-btn au-primary"
                  onClick={() => void handleCopy("current", command, "Command copied to clipboard.")}
                >
                  {copiedId === "current" ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
                  <span>{copiedId === "current" ? "Copied" : "Copy command"}</span>
                </Button>
                <Button className="au-secondary" onClick={handleSaveToQueue}>
                  <ListPlus size={16} aria-hidden="true" />
                  <span>Add to queue</span>
                </Button>
              </div>
            </div>
          )}

          {status && (
            <p className="au-status" role="status" aria-live="polite">{status}</p>
          )}

          <section className="au-queue" aria-labelledby="au-queue-title">
            <header className="au-queue-head">
              <h3 id="au-queue-title">
                To ingest{queue.length > 0 ? ` (${queue.length})` : ""}
              </h3>
              {queue.length > 0 && (
                <div className="au-queue-tools">
                  <Button
                    className="au-mini"
                    onClick={() =>
                      void handleCopy(
                        "all",
                        buildBatchCommands(queue),
                        `Copied ${queue.length} ${queue.length === 1 ? "command" : "commands"} for batch ingest.`,
                      )
                    }
                  >
                    {copiedId === "all" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                    <span>{copiedId === "all" ? "Copied all" : "Copy all"}</span>
                  </Button>
                  <Button className="au-mini" onClick={handleClear}>
                    Clear
                  </Button>
                </div>
              )}
            </header>

            {queue.length === 0 ? (
              <p className="au-empty">
                Bookmark clips from your phone here, then copy them all when you are at your Mac mini.
              </p>
            ) : (
              <ul className="au-list">
                {queue.map((item) => {
                  const itemCommand = buildIngestCommand(item);
                  return (
                    <li key={item.id} className="au-item">
                      <div className="au-item-main">
                        <div className="au-item-tags">
                          <span className="au-chip">{platformLabel(item.platform)}</span>
                          <span className="au-chip">{item.lane === "cantonese" ? "Cantonese" : "Mandarin"}</span>
                          {item.kidSafe && <span className="au-chip au-chip--kid">Kid-safe</span>}
                        </div>
                        <span className="au-item-title">{item.creator || item.url}</span>
                        {item.creator && <span className="au-item-url">{item.url}</span>}
                      </div>
                      <Button
                        className="sf-icon-btn"
                        aria-label={`Copy command for ${item.creator || item.url}`}
                        onClick={() => void handleCopy(item.id, itemCommand, "Queued command copied.")}
                      >
                        {copiedId === item.id ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
                      </Button>
                      <Button
                        className="sf-icon-btn"
                        aria-label={`Remove ${item.creator || item.url}`}
                        onClick={() => handleRemove(item.id)}
                      >
                        <Trash2 size={16} aria-hidden="true" />
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </Surface>
      </DialogContent>
    </Dialog>
  );
}
