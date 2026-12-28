import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { formatTime } from '../fridgeContent.js';

function chapterIndexAt(chapters, time) {
  let found = -1;
  for (let i = 0; i < chapters.length; i += 1) {
    if (chapters[i].time <= time + 0.25) found = i;
    else break;
  }
  return found;
}

const ChapterBar = React.memo(function ChapterBar({
  chapters,
  activeIndex,
  duration,
  timeBusRef,
  bookmarks = [],
  isReachable,
  onSeek,
  onStepChapter,
}) {
  const trackRef = useRef(null);
  const fillRefs = useRef([]);
  const [hoverInfo, setHoverInfo] = useState(null);

  const segments = useMemo(() => {
    if (!chapters?.length || !Number.isFinite(duration) || duration <= 0) return [];
    const list = [];
    if (chapters[0].time > 0) {
      list.push({
        key: 'intro',
        start: 0,
        end: Math.min(chapters[0].time, duration),
        title: '',
        chapterIndex: -1,
      });
    }
    for (let i = 0; i < chapters.length; i += 1) {
      const start = Math.min(chapters[i].time, duration);
      const end = i + 1 < chapters.length ? Math.min(chapters[i + 1].time, duration) : duration;
      if (end <= start) continue;
      list.push({
        key: `${chapters[i].time}:${chapters[i].title}`,
        start,
        end,
        title: chapters[i].title,
        chapterIndex: i,
      });
    }
    return list;
  }, [chapters, duration]);

  const applyTimeToDom = useCallback((t) => {
    const clamped = Math.max(0, Math.min(Number(t) || 0, duration || 0));
    if (trackRef.current) {
      trackRef.current.setAttribute('aria-valuenow', String(Math.floor(clamped)));
    }
    for (let i = 0; i < segments.length; i += 1) {
      const node = fillRefs.current[i];
      if (!node) continue;
      const seg = segments[i];
      const span = seg.end - seg.start;
      let pct = 0;
      if (clamped >= seg.end) pct = 100;
      else if (clamped > seg.start && span > 0) pct = ((clamped - seg.start) / span) * 100;
      node.style.width = `${pct}%`;
    }
  }, [segments, duration]);

  useEffect(() => {
    if (!timeBusRef?.current) return undefined;
    const bus = timeBusRef.current;
    applyTimeToDom(bus.time);
    bus.listeners.add(applyTimeToDom);
    return () => {
      bus.listeners.delete(applyTimeToDom);
    };
  }, [timeBusRef, applyTimeToDom]);

  const timeFromClientX = useCallback((clientX) => {
    const el = trackRef.current;
    if (!el || !duration || duration <= 0) return 0;
    const rect = el.getBoundingClientRect();
    if (!rect.width) return 0;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return ratio * duration;
  }, [duration]);

  const handlePointerMove = useCallback((event) => {
    const el = trackRef.current;
    if (!el || !duration || duration <= 0) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const t = ratio * duration;
    const idx = chapterIndexAt(chapters, t);
    setHoverInfo({
      time: t,
      pct: ratio * 100,
      title: idx >= 0 ? chapters[idx].title : '',
    });
  }, [chapters, duration]);

  const handlePointerLeave = useCallback(() => {
    setHoverInfo(null);
  }, []);

  const handleTrackClick = useCallback((event) => {
    const t = timeFromClientX(event.clientX);
    const idx = chapterIndexAt(chapters, t);
    onSeek?.(t, idx >= 0 ? chapters[idx].title : '');
  }, [timeFromClientX, chapters, onSeek]);

  const handleSliderKeyDown = useCallback((event) => {
    if (!duration || duration <= 0) return;
    const cur = timeBusRef?.current?.time || 0;
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      onSeek?.(Math.min(duration, cur + 10));
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      onSeek?.(Math.max(0, cur - 10));
    } else if (event.key === 'Home') {
      event.preventDefault();
      onSeek?.(0, chapters[0]?.title || '');
    } else if (event.key === 'End') {
      event.preventDefault();
      const last = chapters[chapters.length - 1];
      onSeek?.(last ? last.time : duration, last?.title || '');
    }
  }, [duration, timeBusRef, onSeek, chapters]);

  if (segments.length === 0) return null;

  const activeChapter = activeIndex >= 0 ? chapters[activeIndex] : null;
  const initialNow = Math.floor(timeBusRef?.current?.time || 0);
  const canPrev = activeIndex > 0;
  const canNext = activeIndex < chapters.length - 1;

  return (
    <div className="fridge-chapterbar" data-testid="chapter-bar">
      <div
        ref={trackRef}
        className="fridge-chapterbar__track"
        role="slider"
        tabIndex={0}
        aria-label="Chapter timeline"
        aria-valuemin={0}
        aria-valuemax={Math.floor(duration)}
        aria-valuenow={initialNow}
        aria-valuetext={activeChapter ? `${formatTime(activeChapter.time)} · ${activeChapter.title}` : formatTime(initialNow)}
        onClick={handleTrackClick}
        onMouseMove={handlePointerMove}
        onMouseLeave={handlePointerLeave}
        onKeyDown={handleSliderKeyDown}
      >
        <div className="fridge-chapterbar__segments">
          {segments.map((seg, i) => {
            const widthPct = ((seg.end - seg.start) / duration) * 100;
            const reachable = isReachable ? isReachable(seg.start) : true;
            const active = seg.chapterIndex >= 0 && seg.chapterIndex === activeIndex;
            return (
              <span
                key={seg.key}
                className="fridge-chapterbar__seg"
                style={{ width: `${widthPct}%` }}
                data-active={active ? 'true' : 'false'}
                data-reachable={reachable ? 'true' : 'false'}
              >
                <span
                  ref={(el) => { fillRefs.current[i] = el; }}
                  className="fridge-chapterbar__fill"
                />
              </span>
            );
          })}
        </div>

        {bookmarks.length > 0 && (
          <div className="fridge-chapterbar__pins" aria-hidden="true">
            {bookmarks.map((bm) => {
              const leftPct = Math.max(0, Math.min(100, (bm.t / duration) * 100));
              return (
                <span
                  key={bm.id}
                  className="fridge-chapterbar__pin"
                  style={{ left: `${leftPct}%` }}
                  title={`${formatTime(bm.t)} · ${bm.label}`}
                />
              );
            })}
          </div>
        )}

        {hoverInfo && (
          <div
            className="fridge-chapterbar__tooltip"
            style={{ left: `${Math.max(8, Math.min(92, hoverInfo.pct))}%` }}
            aria-hidden="true"
          >
            <span className="fridge-chapterbar__tooltip-time">{formatTime(hoverInfo.time)}</span>
            {hoverInfo.title && <span className="fridge-chapterbar__tooltip-title">{hoverInfo.title}</span>}
          </div>
        )}
      </div>

      <div className="fridge-chapterbar__now">
        <div className="fridge-chapterbar__current">
          <span className="fridge-chapterbar__index">
            {activeIndex >= 0 ? `${activeIndex + 1} / ${chapters.length}` : `${chapters.length} chapters`}
          </span>
          <span className="fridge-chapterbar__title">
            {activeChapter ? activeChapter.title : chapters[0]?.title}
          </span>
        </div>
        <div className="fridge-chapterbar__controls" role="group" aria-label="Chapter navigation">
          <Button
            type="button"
            variant="ghost"
            className="fridge-pill fridge-pill--ghost fridge-pill--icon"
            aria-label="Previous chapter"
            title="Previous chapter ([)"
            disabled={!canPrev}
            onClick={() => onStepChapter?.(-1)}
          >
            <ChevronLeft aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="fridge-pill fridge-pill--ghost fridge-pill--icon"
            aria-label="Next chapter"
            title="Next chapter (])"
            disabled={!canNext}
            onClick={() => onStepChapter?.(1)}
          >
            <ChevronRight aria-hidden="true" />
          </Button>
        </div>
      </div>
    </div>
  );
});

export default ChapterBar;
