import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

export default function PosterRail({ title, count, variant = 'poster', onSeeAll, children }) {
  const headingId = useId();
  const trackRef = useRef(null);
  const [edges, setEdges] = useState({ start: true, end: true });

  const measure = useCallback(() => {
    const track = trackRef.current;
    if (!track) return;
    const start = track.scrollLeft <= 4;
    const end = track.scrollLeft + track.clientWidth >= track.scrollWidth - 4;
    setEdges((current) => (current.start === start && current.end === end ? current : { start, end }));
  }, []);

  useEffect(() => {
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(trackRef.current);
    return () => observer.disconnect();
  }, [measure, children]);

  const page = (direction) => {
    const track = trackRef.current;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    track.scrollBy({ left: direction * track.clientWidth * 0.82, behavior: reduced ? 'auto' : 'smooth' });
  };

  return (
    <section className="fridge-lane" data-variant={variant} aria-labelledby={headingId}>
      <div className="fridge-lane__head">
        <h3 id={headingId}>{title}</h3>
        {count > 0 && <span className="fridge-lane__count">{count.toLocaleString()}</span>}
        {onSeeAll && (
          <button type="button" className="fridge-lane__all" aria-label={`See all ${title}`} onClick={onSeeAll}>
            See all <ChevronRight aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="fridge-lane__view" data-start={edges.start} data-end={edges.end}>
        <ul ref={trackRef} className="fridge-lane__track" onScroll={measure}>{children}</ul>
        {!edges.start && (
          <button type="button" className="fridge-lane__step" data-side="left" tabIndex={-1} aria-hidden="true" onClick={() => page(-1)}>
            <ChevronLeft />
          </button>
        )}
        {!edges.end && (
          <button type="button" className="fridge-lane__step" data-side="right" tabIndex={-1} aria-hidden="true" onClick={() => page(1)}>
            <ChevronRight />
          </button>
        )}
      </div>
    </section>
  );
}
