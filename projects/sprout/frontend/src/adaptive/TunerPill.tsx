import { Button } from "@ui-sdk/react/button";
import { Sparkles, X } from "lucide-react";
import "./adaptive.css";
import type { TunerNudge } from "./tuner";

export interface TunerPillProps {
  nudge: TunerNudge;
  onAccept: (nudge: TunerNudge) => void;
  onDismiss: (nudge: TunerNudge) => void;
}

export function TunerPill({ nudge, onAccept, onDismiss }: TunerPillProps) {
  const actionLabel =
    nudge.direction === "easier"
      ? nudge.suggestedSpeed !== null
        ? `Easier · ${nudge.suggestedSpeed}×`
        : "Easier clip"
      : "Step up";

  return (
    <div className="ad-pill" role="status" aria-live="polite" data-testid="tuner-pill" data-direction={nudge.direction}>
      <Sparkles size={15} aria-hidden="true" />
      <span className="ad-pill-msg">{nudge.message}</span>
      <Button className="ad-pill-act" onClick={() => onAccept(nudge)}>
        {actionLabel}
      </Button>
      <Button className="ad-pill-dismiss" aria-label="Dismiss suggestion" onClick={() => onDismiss(nudge)}>
        <X size={16} aria-hidden="true" />
      </Button>
    </div>
  );
}
