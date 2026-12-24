import React, { useRef, useState } from 'react';
import { ArrowRight } from 'lucide-react';

export default function RoofConfirmation({ team, target = 5, onConfirm, disabled }) {
  const [progress, setProgress] = useState(0);
  const drag = useRef(null);
  const label = `${team} lose 0–${target}`;
  const release = () => {
    drag.current = null;
    setProgress(0);
    if (!disabled && progress >= 88) onConfirm();
  };
  return (
    <div className="dv-loss">
      <div
        className="dv-swipe-track"
        tabIndex={0}
        role="slider"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress}
        aria-description="Slide right or use End then Enter to confirm"
        onKeyDown={(event) => {
          if (event.key === 'Enter') release();
          else if (['End', 'Home', 'ArrowRight', 'ArrowLeft'].includes(event.key)) {
            event.preventDefault();
            setProgress({
              End: 100,
              Home: 0,
              ArrowRight: Math.min(100, progress + 10),
              ArrowLeft: Math.max(0, progress - 10),
            }[event.key]);
          }
        }}
        onPointerDown={(event) => {
          if (!event.isPrimary) return;
          event.stopPropagation();
          if (event.clientX - event.currentTarget.getBoundingClientRect().left > 64) return;
          drag.current = event.clientX;
          event.currentTarget.setPointerCapture?.(event.pointerId);
          setProgress(0);
        }}
        onPointerMove={(event) => {
          if (!event.isPrimary || drag.current === null) return;
          event.stopPropagation();
          const travel = Math.max(1, event.currentTarget.clientWidth - 62);
          const fraction = (event.clientX - drag.current) / travel;
          setProgress(Math.max(0, Math.min(100, Math.round(fraction * 100))));
        }}
        onPointerCancel={() => {
          drag.current = null;
          setProgress(0);
        }}
        onPointerUp={(event) => {
          if (event.isPrimary && drag.current !== null) {
            event.stopPropagation();
            release();
          }
        }}
      >
        <span>{label}</span>
        <i style={{ left: `calc(5px + ${progress}% - ${progress * 0.62}px)` }}>
          <ArrowRight size={22} strokeWidth={2.4} aria-hidden="true" />
        </i>
      </div>
    </div>
  );
}
