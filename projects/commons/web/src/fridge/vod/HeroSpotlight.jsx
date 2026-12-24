import React from 'react';
import { Button } from '@/components/ui/button';
import { Info, Play } from 'lucide-react';
import { formatTime } from '../fridgeContent.js';
import { formatRuntime } from './present.js';
import { useCapturedPoster } from './vodPosters.js';
import { chapterCount, stateBadge } from './vodSearch.js';
import WideArt from './WideArt.jsx';

export default function HeroSpotlight({ item, path, resume, meta, view, artwork, cacheItems, onPlay, onDetails }) {
  const captured = useCapturedPoster(item.library_id, path);
  const member = meta?.members?.find((candidate) => candidate.path === path);
  const manifest = meta?.manifest;
  const badge = stateBadge(item, member ? [member] : meta?.members, cacheItems);
  const chapters = chapterCount(manifest, path);
  const duration = resume?.d || manifest?.videos?.find((video) => video.path === path)?.duration_s || manifest?.duration_s || 0;
  const [, headline, place] = /^(.{12,}?)\s+—\s+(.+)$/.exec(view.title) || [null, view.title, ''];
  const ready = badge.tone === 'ready' || badge.tone === 'pinned';
  const eyebrow = resume ? 'Continue watching' : ready ? 'Ready in Fridge' : badge.tone === 'thawing' ? badge.label : 'In your Fridge';
  const facts = [
    view.year,
    duration > 0 && formatRuntime(duration),
    chapters > 1 && `${chapters} chapters`,
    resume && `${formatTime(Math.max(0, resume.d - resume.t))} left`,
  ].filter(Boolean).join(' · ');

  return (
    <section className="fridge-hero" aria-label={view.title}>
      <div className="fridge-hero__backdrop" aria-hidden="true">
        <WideArt
          wide={view.wide || (view.portrait ? '' : captured)}
          portrait={view.portrait}
          thumbIds={view.thumbIds}
          seed={item.library_id}
          width={1280}
          eager
          onError={artwork.refresh}
        />
      </div>
      <div className="fridge-hero__body">
        <p className="fridge-hero__eyebrow">{eyebrow} · {view.kind}</p>
        <h2 className="fridge-hero__title" aria-label={view.title}>
          {headline.split(/\s+(?=b2b\s)/i).map((part, index) => (
            <React.Fragment key={index}>{index > 0 && ' '}<span className="fridge-hero__name">{part}</span></React.Fragment>
          ))}
        </h2>
        {(place || view.detail) && <p className="fridge-hero__detail">{[place, view.detail].filter(Boolean).join(' · ')}</p>}
        {facts && <p className="fridge-hero__facts">{facts}</p>}
        {resume && (
          <span className="fridge-hero__track" aria-hidden="true">
            <span style={{ width: `${Math.min(100, (resume.t / resume.d) * 100)}%` }} />
          </span>
        )}
        <div className="fridge-hero__actions">
          <Button type="button" className="fridge-pill fridge-hero__play" onClick={onPlay}>
            <Play fill="currentColor" aria-hidden="true" />
            {resume ? `Resume ${formatTime(resume.t)}` : 'Play'}
          </Button>
          <Button type="button" variant="ghost" className="fridge-pill fridge-glass" onClick={onDetails}>
            <Info aria-hidden="true" />
            {chapters > 0 ? 'Chapters & Details' : 'Details'}
          </Button>
        </div>
      </div>
    </section>
  );
}
