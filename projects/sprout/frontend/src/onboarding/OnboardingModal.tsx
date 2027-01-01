import { useRef } from "react";
import { Dialog, DialogBackdrop, DialogContent } from "@ui-sdk/react/dialog";
import { stopSpeaking } from "../speech";
import { LevelCheck, type LevelCheckProps } from "./LevelCheck";
import "./onboarding.css";

export interface OnboardingModalProps extends Omit<LevelCheckProps, "onLeave" | "onStart"> {
  open: boolean;
  onClose: () => void;
  /** The learner tapped "Start here" on the result. */
  onStart: () => void;
}

/** The starting check. It opens by itself once, and again from the display settings. */
export function OnboardingModal({ open, onClose, onStart, ...check }: OnboardingModalProps) {
  const { prefs, onPrefsChange } = check;
  const sheet = useRef<HTMLDivElement>(null);

  async function leave() {
    stopSpeaking();
    if (!prefs.onboarding_completed) await onPrefsChange({ onboarding_completed: true });
    onClose();
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) void leave(); }}>
      <DialogBackdrop className="sf-scrim" />
      <DialogContent ref={sheet} initialFocus={() => sheet.current} className="sf-sheet lc-sheet">
        {open && <LevelCheck {...check} onLeave={() => void leave()} onStart={() => void leave().then(onStart)} />}
      </DialogContent>
    </Dialog>
  );
}
