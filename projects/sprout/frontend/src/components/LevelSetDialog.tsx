import React, { useEffect, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@ui-sdk/react/dialog";
import { SlidersHorizontal, X } from "lucide-react";
import type { Lane, LevelProfile } from "../api";

interface LevelSetDialogProps {
  lane: Lane;
  current: LevelProfile | null;
  onSave: (input: {
    lane: Lane;
    ear_band: number;
    tone_score: number;
    read_band: number;
    speak_band: number;
    summary: string;
  }) => Promise<void>;
}

export function LevelSetDialog({ lane, current, onSave }: LevelSetDialogProps) {
  const [open, setOpen] = useState(false);
  const [earBand, setEarBand] = useState(current?.ear_band ?? 1);
  const [toneScore, setToneScore] = useState(current?.tone_score ?? 70);
  const [readBand, setReadBand] = useState(current?.read_band ?? 1);
  const [speakBand, setSpeakBand] = useState(current?.speak_band ?? 1);
  const [summary, setSummary] = useState(current?.summary ?? "");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setEarBand(current?.ear_band ?? 1);
    setToneScore(current?.tone_score ?? 70);
    setReadBand(current?.read_band ?? 1);
    setSpeakBand(current?.speak_band ?? 1);
    setSummary(current?.summary ?? "");
  }, [current, lane]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await onSave({
        lane,
        ear_band: earBand,
        tone_score: toneScore,
        read_band: readBand,
        speak_band: speakBand,
        summary: summary.trim(),
      });
      setOpen(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger className="sp-btn">
        <SlidersHorizontal size={15} aria-hidden="true" />
        {current
          ? `L${current.ear_band} Ear · ${Math.round(current.tone_score)}% Tone`
          : "4-Axis Level-Set"}
      </DialogTrigger>
      <DialogBackdrop className="sp-dialog-backdrop" />
      <DialogContent className="sp-dialog-content">
        <div className="sp-row sp-row--between" style={{ marginBottom: 10 }}>
          <div>
            <DialogTitle style={{ margin: 0, fontFamily: "var(--serif)", fontSize: "var(--text-xl)" }}>
              4-Axis Level-Set ({lane === "cantonese" ? "HK Cantonese" : "Taiwan Mandarin"})
            </DialogTitle>
            <DialogDescription className="sp-muted" style={{ margin: "4px 0 0" }}>
              Measure your jagged profile across Ear, Tone, Reading, and Speaking instead of guessing a single label.
            </DialogDescription>
          </div>
          <DialogClose className="sp-btn sp-btn--ghost" aria-label="Close level set">
            <X size={18} aria-hidden="true" />
          </DialogClose>
        </div>

        <form className="sp-stack" onSubmit={handleSubmit}>
          <div className="sp-grid-2">
            <div className="sp-field">
              <label htmlFor="lvl-ear">Ear comprehension band (L1–L4)</label>
              <select
                id="lvl-ear"
                className="sp-select"
                value={earBand}
                onChange={(e) => setEarBand(Number(e.target.value))}
              >
                <option value={1}>L1 · Everyday short turns</option>
                <option value={2}>L2 · Errands &amp; plans</option>
                <option value={3}>L3 · Daily catch-up</option>
                <option value={4}>L4 · Nuance &amp; longer turns</option>
              </select>
            </div>

            <div className="sp-field">
              <label htmlFor="lvl-tone">Tone discrimination score (%)</label>
              <input
                id="lvl-tone"
                type="number"
                min={0}
                max={100}
                className="sp-input"
                value={toneScore}
                onChange={(e) => setToneScore(Number(e.target.value))}
              />
            </div>

            <div className="sp-field">
              <label htmlFor="lvl-read">Character reading band (L1–L4)</label>
              <select
                id="lvl-read"
                className="sp-select"
                value={readBand}
                onChange={(e) => setReadBand(Number(e.target.value))}
              >
                <option value={1}>L1 · Sound-first, few characters</option>
                <option value={2}>L2 · Common signs &amp; menus</option>
                <option value={3}>L3 · Short messages &amp; captions</option>
                <option value={4}>L4 · Comfortable reading</option>
              </select>
            </div>

            <div className="sp-field">
              <label htmlFor="lvl-speak">Spoken recall band (L1–L4)</label>
              <select
                id="lvl-speak"
                className="sp-select"
                value={speakBand}
                onChange={(e) => setSpeakBand(Number(e.target.value))}
              >
                <option value={1}>L1 · Ready phrases</option>
                <option value={2}>L2 · Short back-and-forth</option>
                <option value={3}>L3 · Casual conversation</option>
                <option value={4}>L4 · Extended stories</option>
              </select>
            </div>
          </div>

          <div className="sp-field">
            <label htmlFor="lvl-summary">Focus note for tutor brief (optional)</label>
            <input
              id="lvl-summary"
              className="sp-input"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder="e.g. Strong ear for family phrases, tightening Tone 5 vs 6"
            />
          </div>

          <div className="sp-row">
            <Button type="submit" className="sp-btn--primary" disabled={busy}>
              Save calibration
            </Button>
            <DialogClose className="sp-btn">Cancel</DialogClose>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
