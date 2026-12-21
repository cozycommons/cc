import React, { useRef, useState } from 'react';

export default function RoofConfirmation({ team, onConfirm, disabled }) {
  const [progress, setProgress] = useState(0);
  const drag = useRef(null);
  const label = `${team} lose 0–5`;
  const release = () => {
    drag.current = null;
    setProgress(0);
    if (!disabled && progress >= 90) onConfirm();
  };
  return (
    <div className="dv-loss">
      Swipe to confirm
      <div className="dv-track" tabIndex={0} role="slider" aria-label={label}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress} aria-description="Slide right or use End then Enter to confirm"
        onKeyDown={(event) => {
          if (event.key === 'Enter') release();
          else if (['End', 'Home', 'ArrowRight', 'ArrowLeft'].includes(event.key)) {
            event.preventDefault();
            setProgress({ End: 100, Home: 0, ArrowRight: Math.min(100, progress + 10), ArrowLeft: Math.max(0, progress - 10) }[event.key]);
          }
        }}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.clientX - event.currentTarget.getBoundingClientRect().left > 56) return;
          drag.current = event.clientX;
          event.currentTarget.setPointerCapture(event.pointerId);
          setProgress(0);
        }}
        onPointerMove={(event) => {
          if (!event.isPrimary || drag.current === null) return;
          const fraction = (event.clientX - drag.current) / (event.currentTarget.clientWidth - 56);
          setProgress(Math.max(0, Math.min(100, Math.round(fraction * 100))));
        }}
        onPointerCancel={() => { drag.current = null; setProgress(0); }}
        onPointerUp={(event) => { if (event.isPrimary && drag.current !== null) release(); }}>
        <b>{label}</b>
        <i style={{ left: `calc(4px + ${progress}% - ${progress * .56}px)` }}>→</i>
      </div>
    </div>
  );
}
