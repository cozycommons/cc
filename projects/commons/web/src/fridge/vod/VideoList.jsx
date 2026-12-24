import React from 'react';
import { Check } from 'lucide-react';
import { formatTime, videoTitle } from '../fridgeContent.js';
import { memberStateLabel } from '../LibraryFiles.jsx';
import { getResume } from './vodResume.js';

export default function VideoList({ libraryId, videos, manifest, currentPath, onSelect }) {
  const byPath = new Map((manifest?.videos || []).map((entry) => [entry.path, entry]));

  return (
    <div className="fridge-rail__scroll">
      <ol className="fridge-rail__list">
        {videos.map((member, index) => {
          const meta = byPath.get(member.path);
          const title = meta?.title || videoTitle(member.path);
          const resume = getResume(libraryId, member.path);
          const active = member.path === currentPath;
          const parts = [];
          if (meta?.duration_s) parts.push(formatTime(meta.duration_s));
          parts.push(memberStateLabel(member));
          if (resume && !resume.done && resume.t > 0) parts.push(`${formatTime(resume.t)} watched`);

          return (
            <li key={member.path}>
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
                </span>
                {active
                  ? <span className="fridge-now" aria-hidden="true"><i /><i /><i /></span>
                  : resume?.done && <Check className="fridge-rail__check" aria-label="Watched" />}
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
