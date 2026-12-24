import React, { useEffect, useRef } from 'react';
import { formatTime } from '../fridgeContent.js';

export default function ChapterList({ chapters, activeIndex, isReachable, onSelect }) {
  const scrollRef = useRef(null);
  const pausedUntil = useRef(0);
  const activeRef = useRef(null);

  useEffect(() => {
    if (activeIndex < 0 || !scrollRef.current || !activeRef.current) return;
    if (Date.now() < pausedUntil.current) return;
    const container = scrollRef.current;
    const item = activeRef.current;
    const top = item.offsetTop;
    const bottom = top + item.offsetHeight;
    if (top < container.scrollTop) {
      container.scrollTop = Math.max(0, top - 8);
    } else if (bottom > container.scrollTop + container.clientHeight) {
      container.scrollTop = bottom - container.clientHeight + 8;
    }
  }, [activeIndex]);

  return (
    <div
      ref={scrollRef}
      className="fridge-rail__scroll"
      onScroll={() => { pausedUntil.current = Date.now() + 5000; }}
    >
      <ol className="fridge-rail__list">
        {chapters.map((chapter, index) => {
          const active = index === activeIndex;
          const reachable = isReachable ? isReachable(chapter.time) : true;
          return (
            <li key={`${chapter.time}:${chapter.title}`}>
              <button
                ref={active ? activeRef : null}
                type="button"
                className="fridge-chapter-btn"
                aria-current={active ? 'true' : undefined}
                onClick={() => onSelect(chapter)}
              >
                <span className="fridge-chapter__time">{formatTime(chapter.time)}</span>
                <span className="fridge-chapter__text">
                  <span className="fridge-rail__title">{chapter.title}</span>
                  {chapter.artist && <span className="fridge-rail__sub">{chapter.artist}</span>}
                  {!reachable && <span className="fridge-rail__sub">Not thawed yet</span>}
                </span>
                {active && <span className="fridge-now" aria-hidden="true"><i /><i /><i /></span>}
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
