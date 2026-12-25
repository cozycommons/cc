import React, { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Check, Search, X } from 'lucide-react';
import { formatTime, videoTitle } from '../fridgeContent.js';
import { memberStateLabel } from '../LibraryFiles.jsx';
import { getResume, readResumeStore, watchedCount } from './vodResume.js';
import { normalizeText } from './vodSearch.js';

const FILTER_THRESHOLD = 10;

const VideoList = React.memo(function VideoList({
  libraryId,
  videos,
  manifest,
  currentPath,
  history = null,
  onSelect,
  onToggleWatched,
}) {
  const [query, setQuery] = useState('');
  const showFilter = videos.length >= FILTER_THRESHOLD;

  useEffect(() => {
    if (!showFilter && query) setQuery('');
  }, [showFilter, query]);

  const byPath = useMemo(
    () => new Map((manifest?.videos || []).map((entry) => [entry.path, entry])),
    [manifest],
  );

  const videoPaths = useMemo(() => videos.map((v) => v.path), [videos]);
  const resumeStore = history || readResumeStore();
  const { watched: doneCount } = useMemo(
    () => watchedCount(resumeStore, libraryId, videoPaths),
    [resumeStore, libraryId, videoPaths],
  );

  const entries = useMemo(() => {
    const indexed = videos.map((member, index) => {
      const meta = byPath.get(member.path);
      const title = meta?.title || videoTitle(member.path);
      return { member, index, meta, title };
    });
    const needle = showFilter ? normalizeText(query).trim() : '';
    if (!needle) return indexed;
    return indexed.filter(({ member, title }) => (
      normalizeText(`${title} ${member.path}`).includes(needle)
    ));
  }, [videos, byPath, showFilter, query]);

  return (
    <div className="fridge-rail__scroll">
      {videos.length > 0 && doneCount > 0 && (
        <div className="fridge-rail__summary" aria-label="Watched progress">
          <span>{doneCount} of {videos.length} watched</span>
        </div>
      )}

      {showFilter && (
        <div className="fridge-rail__filter">
          <Search className="fridge-rail__filter-icon" aria-hidden="true" />
          <Input
            type="search"
            className="fridge-rail__filter-input"
            aria-label="Filter videos"
            placeholder="Filter videos…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                setQuery('');
              }
            }}
          />
          {query && (
            <Button
              type="button"
              variant="ghost"
              className="fridge-pill fridge-pill--ghost fridge-pill--icon fridge-rail__filter-clear"
              aria-label="Clear video filter"
              onClick={() => setQuery('')}
            >
              <X aria-hidden="true" />
            </Button>
          )}
        </div>
      )}

      {entries.length === 0 ? (
        <p className="fridge-rail__empty">No matching videos.</p>
      ) : (
        <ol className="fridge-rail__list">
          {entries.map(({ member, index, meta, title }) => {
            const resume = resumeStore[libraryId]?.[member.path] ?? getResume(libraryId, member.path);
            const active = member.path === currentPath;
            const isWatched = Boolean(resume?.done);
            const progressPct = resume && !resume.done && resume.t > 0 && resume.d > 0
              ? Math.min(100, Math.round((resume.t / resume.d) * 100))
              : 0;
            const parts = [];
            if (meta?.duration_s) parts.push(formatTime(meta.duration_s));
            parts.push(memberStateLabel(member));
            if (resume && !resume.done && resume.t > 0) parts.push(`${formatTime(resume.t)} watched`);

            return (
              <li key={member.path} className="fridge-video-row">
                <button
                  type="button"
                  className="fridge-video-btn"
                  aria-label={`Play ${title}`}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => onSelect(member)}
                >
                  <span className="fridge-video__num">{index + 1}</span>
                  <span className="fridge-video__text">
                    <span className="fridge-rail__title">{title}</span>
                    <span className="fridge-rail__sub">{parts.join(' · ')}</span>
                    {progressPct > 0 && (
                      <span className="fridge-video__progress" aria-hidden="true">
                        <span className="fridge-video__progress-fill" style={{ width: `${progressPct}%` }} />
                      </span>
                    )}
                  </span>
                  {active
                    ? <span className="fridge-now" aria-hidden="true"><i /><i /><i /></span>
                    : (!onToggleWatched && isWatched && <Check className="fridge-rail__check" aria-label="Watched" />)}
                </button>
                {onToggleWatched && (
                  <button
                    type="button"
                    className="fridge-video__watched"
                    aria-pressed={isWatched}
                    aria-label={isWatched ? `Mark ${title} unwatched` : `Mark ${title} watched`}
                    title={isWatched ? 'Mark unwatched' : 'Mark watched'}
                    onClick={() => onToggleWatched(member, meta?.duration_s)}
                  >
                    <Check aria-hidden="true" />
                  </button>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
});

export default VideoList;
