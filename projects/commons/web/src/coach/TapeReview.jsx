import React, { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { formatMapTitle } from './coachMaps.js';
import { sightOffset } from './engine/study-analysis.js';

function clipKey(clip) {
  return `${clip.match_id}/${clip.fight_id}`;
}

function clipName(clip) {
  const { weapon, opponent_agent } = clip.metrics_json || {};
  return `R${clip.round_num == null ? '–' : clip.round_num + 1} · ${weapon || '–'} vs ${opponent_agent || '–'}`;
}

export function ReviewMarks({ marks, reels, open }) {
  const flagged = new Map();
  for (const reel of reels) {
    for (const clip of reel.clips) {
      if (marks[clipKey(clip)] === 'not sure') flagged.set(clipKey(clip), clip);
    }
  }
  if (!flagged.size) return null;
  return (
    <div>
      <h3>Not sure · open in Fight Study</h3>
      <div className="loop-actions">
        {[...flagged.values()].map(clip => (
          <Button key={clipKey(clip)} variant="outline" onClick={() => open(clip)}>
            {formatMapTitle(clip.map_id)} · {clipName(clip)}
          </Button>
        ))}
      </div>
    </div>
  );
}

export default function TapeReview({ Viewer, reel, token, maps, matches, marks, toggleMark, open, choose, onGoWeek }) {
  const queueRef = useRef(null);
  const restartRef = useRef(null);
  const [index, setIndex] = useState(0);
  const [repeat, setRepeat] = useState(0);
  const [status, setStatus] = useState('Loading clip…');
  const [offsets, setOffsets] = useState({});
  const clip = reel.clips[index];
  const map = maps.find(m => m.map_id === clip?.map_id?.toLowerCase());
  const key = clip && clipKey(clip);
  const offset = offsets[key] || (clip && sightOffset(clip));
  const playlist = useMemo(() => ({
    clip,
    repeat,
    onSight(value) {
      setStatus('');
      setOffsets(previous => ({ ...previous, [key]: value }));
    },
    onError: setStatus,
    onEnd() {
      setStatus('Loading clip…');
      setIndex(index + 1);
    },
  }), [clip, index, key, repeat]);

  function play(i) {
    const nextIdx = Math.max(0, i);
    setStatus('Loading clip…');
    setIndex(nextIdx);
    setRepeat(n => n + 1);
  }

  useEffect(() => {
    if (restartRef.current && document.activeElement === document.body) restartRef.current.focus({ preventScroll: true });
    const current = queueRef.current?.querySelector('[aria-current]');
    if (!current) return;
    const queue = queueRef.current;
    const top = current.getBoundingClientRect().top - queue.getBoundingClientRect().top;
    if (top < 0) queue.scrollTop += top;
    else if (top + current.offsetHeight > queue.clientHeight) queue.scrollTop += top + current.offsetHeight - queue.clientHeight;
  }, [index]);

  const isHeadHeightReel = reel.tag === 'off_head_height';
  const canMarkLow = isHeadHeightReel && offset?.endsWith(' low') && Boolean(offsets[key]);
  const isConfirmedLow = (mark) => mark === 'confirmed low' || mark === 'yep, low';
  const lowCount = reel.clips.filter(c => isConfirmedLow(marks[clipKey(c)])).length;
  const notSureCount = reel.clips.filter(c => marks[clipKey(c)] === 'not sure').length;

  useEffect(() => {
    if (!clip) return;
    function handleKey(event) {
      if (event.repeat || event.ctrlKey || event.altKey || event.metaKey || event.defaultPrevented ||
          event.target.closest?.('input, select, textarea, [contenteditable], [role=tablist], [role=dialog], [role=menu]') ||
          ((event.key === ' ' || event.key === 'Enter') && event.target.closest?.('button, a, summary'))) return;
      switch (event.key.toLowerCase()) {
        case ' ': play(index); break;
        case 'arrowleft': if (index > 0) play(index - 1); else return; break;
        case 'arrowright': play(index + 1); break;
        case 'l': if (canMarkLow) toggleMark(key, 'confirmed low'); else return; break;
        case '?': toggleMark(key, 'not sure'); break;
        case 'enter':
        case 'escape': open(clip); break;
        default: return;
      }
      event.preventDefault();
    }
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  });

  return (
    <Card className="tape-loop">
      <div className="loop-heading">
        <h2>Review · {reel.title}</h2>
        <div className="loop-actions">
          {(lowCount > 0 || notSureCount > 0) && (
            <small className="loop-mark-tally">
              {[lowCount ? `${lowCount} confirmed low` : '', notSureCount ? `${notSureCount} sent to Week` : ''].filter(Boolean).join(' · ')}
            </small>
          )}
          <Button size="sm" variant="outline" onClick={choose}>All reels</Button>
        </div>
      </div>
      {clip ? (
        <div className="loop-player">
          <div>
            <h3 aria-live="polite">{index + 1} of {reel.clips.length} · {formatMapTitle(clip.map_id)} · {clipName(clip)}</h3>
            <div className="loop-frame">
              {map && (
                <Suspense fallback={null}>
                  <div inert>
                    <Viewer token={token} maps={maps} matches={matches} mapMeta={map} matchId={clip.match_id}
                      initialClip={clip} initialMode="study" playlist={playlist} />
                  </div>
                </Suspense>
              )}
              {(!map || status) && <div className="loop-status" role="status">{map ? status : 'Map unavailable. Choose another clip.'}</div>}
            </div>
            <div className="loop-actions loop-keys">
              <Button variant="ghost" disabled={index <= 0} onClick={() => play(index - 1)}><kbd>←</kbd> prev</Button>
              <Button variant="ghost" onClick={() => play(index)}><kbd>Space</kbd> replay</Button>
              <Button variant="ghost" onClick={() => play(index + 1)}><kbd>→</kbd> next</Button>
              {isHeadHeightReel && (
                <Button variant="ghost" disabled={!canMarkLow} aria-pressed={isConfirmedLow(marks[key])} onClick={() => toggleMark(key, 'confirmed low')}><kbd>L</kbd> confirm low</Button>
              )}
              <Button variant="ghost" aria-pressed={marks[key] === 'not sure'} onClick={() => toggleMark(key, 'not sure')}><kbd>?</kbd> not sure, send to Week</Button>
              <Button variant="ghost" onClick={() => open(clip)}><kbd>Enter</kbd> open full Fight Study</Button>
            </div>
          </div>
          <div className="loop-queue" ref={queueRef}>
            {reel.clips.map((item, i) => {
              const id = clipKey(item);
              return (
                <Button key={id} variant="outline" aria-current={index === i ? 'step' : undefined} onClick={() => play(i)}>
                  <span>{clipName(item)}</span>{' '}
                  <strong>{(marks[id] === 'yep, low' ? 'confirmed low' : marks[id]) || offsets[id] || sightOffset(item) || '–'}</strong>
                </Button>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="loop-complete">
          <div className="loop-complete-copy">
            <strong role="status">Reel complete</strong>
            <small>
              {[
                `${reel.clips.length} ${reel.clips.length === 1 ? 'clip' : 'clips'} reviewed`,
                lowCount ? `${lowCount} confirmed low` : '',
                notSureCount ? `${notSureCount} marked "not sure" for Week` : '',
              ].filter(Boolean).join(' · ')}
            </small>
          </div>
          <div className="loop-actions">
            {notSureCount > 0 && onGoWeek && (
              <Button className="loop-watch" onClick={onGoWeek}>Open marked in Week →</Button>
            )}
            <Button ref={restartRef} variant="outline" onClick={() => play(0)}>Watch again</Button>
            <Button variant="outline" onClick={choose}>All reels</Button>
          </div>
        </div>
      )}
    </Card>
  );
}
