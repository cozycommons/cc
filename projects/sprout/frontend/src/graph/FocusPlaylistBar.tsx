import { useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Check, Film, Mic, Play, Sparkles, X } from "lucide-react";
import type { LaneType } from "../../../src/contracts/watch.ts";
import type { ClipFocus, ShadowRequest } from "../shell";
import type { FocusClipStep, FocusPlaylist, FocusSayStep } from "./focusPlaylist";

export interface FocusPlaylistBarProps {
  lane: LaneType;
  focusCount: number;
  focusPlaylist: FocusPlaylist;
  quickPlaylist: FocusPlaylist;
  onOpenClip: (focus: ClipFocus) => void;
  onSay: (request: ShadowRequest) => void;
  onProgress: () => void;
}

function summaryText(playlist: FocusPlaylist): string {
  const parts: string[] = [];
  if (playlist.clipSteps.length > 0) {
    parts.push(`${playlist.clipSteps.length} ${playlist.clipSteps.length === 1 ? "clip" : "clips"}`);
  }
  if (playlist.saySteps.length > 0) {
    parts.push(`${playlist.saySteps.length} say it`);
  }
  if (playlist.estMinutes > 0) {
    parts.push(`~${playlist.estMinutes} min`);
  }
  return parts.join(" · ");
}

export function FocusPlaylistBar({
  lane,
  focusCount,
  focusPlaylist,
  quickPlaylist,
  onOpenClip,
  onSay,
  onProgress,
}: FocusPlaylistBarProps) {
  const [activeSource, setActiveSource] = useState<"focus" | "recommended" | null>(null);
  const [doneIds, setDoneIds] = useState<ReadonlySet<string>>(() => new Set());

  const hasFocus = focusCount > 0 && focusPlaylist.steps.length > 0;
  const hasQuick = quickPlaylist.steps.length > 0;
  if (!hasFocus && !hasQuick) return null;

  const activePlaylist =
    activeSource === "focus" && hasFocus
      ? focusPlaylist
      : activeSource === "recommended" && hasQuick
        ? quickPlaylist
        : null;

  const markDone = (stepId: string) => {
    setDoneIds((prev) => {
      if (prev.has(stepId)) return prev;
      const next = new Set(prev);
      next.add(stepId);
      return next;
    });
  };

  function openClipStep(playlist: FocusPlaylist, step: FocusClipStep) {
    markDone(step.id);
    onOpenClip({
      clipId: step.clipId,
      ...(step.lineId ? { lineId: step.lineId } : {}),
      ...(step.patternId ? { patternId: step.patternId } : {}),
      ...(playlist.patternIds.length > 0 ? { patternIds: playlist.patternIds } : {}),
      filterLabel: playlist.source === "focus" ? `My Focus (${playlist.nodeIds.length})` : "3-min Focus",
    });
  }

  function runSayStep(step: FocusSayStep) {
    onSay({
      ...step.request,
      onResult: (_result, passed) => {
        if (passed) markDone(step.id);
      },
      onProgress: () => {
        markDone(step.id);
        onProgress();
      },
    });
  }

  function startPlaylist(source: "focus" | "recommended") {
    setActiveSource(source);
    setDoneIds(new Set());
  }

  const nextSayStep = activePlaylist?.saySteps.find((step) => !doneIds.has(step.id)) ?? activePlaylist?.saySteps[0];
  const doneCount = activePlaylist ? activePlaylist.steps.filter((step) => doneIds.has(step.id)).length : 0;

  return (
    <section className="lg-playlist" aria-label="Focus playlist" data-testid="focus-playlist-bar">
      <div className="lg-playlist-bar">
        {hasFocus && (
          <Button
            className="sf-btn lg-playlist-primary"
            onClick={() => startPlaylist("focus")}
          >
            <Play size={16} aria-hidden="true" />
            Play my focus ({focusCount})
          </Button>
        )}
        {hasQuick && (
          <Button
            className={hasFocus ? "lg-playlist-secondary" : "sf-btn lg-playlist-primary"}
            onClick={() => startPlaylist("recommended")}
          >
            <Sparkles size={16} aria-hidden="true" />
            Start 3-min focus
          </Button>
        )}
        <span className="lg-playlist-meta">
          {summaryText(hasFocus ? focusPlaylist : quickPlaylist)}
        </span>
      </div>

      {activePlaylist && (
        <div className="lg-queue" data-testid="focus-playlist-queue">
          <header className="lg-queue-head">
            <div>
              <strong>
                {activePlaylist.source === "focus"
                  ? `My Focus queue (${activePlaylist.nodeIds.length})`
                  : "3-min Focus queue"}
              </strong>
              <span>
                {summaryText(activePlaylist)} · {doneCount}/{activePlaylist.steps.length} done
              </span>
            </div>
            <Button
              className="sf-icon-btn"
              aria-label="Close focus queue"
              onClick={() => setActiveSource(null)}
            >
              <X size={18} aria-hidden="true" />
            </Button>
          </header>

          <div className="lg-queue-actions">
            {activePlaylist.watchFocus && (
              <Button
                className="sf-btn lg-queue-cta"
                onClick={() => {
                  for (const step of activePlaylist.clipSteps) markDone(step.id);
                  onOpenClip(activePlaylist.watchFocus!);
                }}
              >
                <Film size={16} aria-hidden="true" />
                Watch focus clips ({activePlaylist.clipSteps.length})
              </Button>
            )}
            {nextSayStep && (
              <Button
                className={activePlaylist.watchFocus ? "lg-playlist-secondary" : "sf-btn lg-queue-cta"}
                onClick={() => runSayStep(nextSayStep)}
              >
                <Mic size={16} aria-hidden="true" />
                {doneCount > 0 ? `Next: Say ${nextSayStep.label}` : `Start Say it (${activePlaylist.saySteps.length})`}
              </Button>
            )}
          </div>

          <ol className="lg-queue-steps">
            {activePlaylist.steps.map((step, index) => {
              const done = doneIds.has(step.id);
              return (
                <li key={step.id} data-done={done}>
                  <Button
                    className="lg-queue-step"
                    onClick={() => {
                      if (step.kind === "clip") openClipStep(activePlaylist, step);
                      else runSayStep(step);
                    }}
                  >
                    <span className="lg-queue-num" aria-hidden="true">
                      {done ? <Check size={14} /> : index + 1}
                    </span>
                    <span className="lg-queue-kind">
                      {step.kind === "clip" ? <Film size={15} aria-hidden="true" /> : <Mic size={15} aria-hidden="true" />}
                      {step.kind === "clip" ? "Watch" : "Say it"}
                    </span>
                    <span className="lg-queue-text">
                      <strong lang={lane === "cantonese" ? "zh-HK" : "zh-TW"}>{step.label}</strong>
                      <small>{step.kind === "clip" ? step.title : `${step.reading} · ${step.gloss}`}</small>
                    </span>
                  </Button>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </section>
  );
}
