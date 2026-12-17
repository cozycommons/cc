import React, { Suspense, useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { formatMapTitle } from './coachMaps.js';
import { sightOffset } from './engine/study-analysis.js';

function clipKey(clip) {
  return `${clip.match_id}/${clip.fight_id}`;
}

function clipName(clip) {
  const { weapon, opponent_agent } = clip.metrics_json;
  return `R${clip.round_num + 1} · ${weapon || 'Weapon'} vs ${opponent_agent || 'Enemy'}`;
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

export default function TapeReview({ Viewer, reel, token, maps, matches, marks, setMarks, open, choose }) {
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
    setStatus('Loading clip…');
    setIndex(i);
    setRepeat(n => n + 1);
  }

  function mark(value) {
    setMarks(previous => ({ ...previous, [key]: previous[key] === value ? null : value }));
  }

  useEffect(() => {
    document.querySelector('.loop-queue [aria-current]')?.scrollIntoView?.({ block: 'nearest' });
  }, [index]);

  const canMarkLow = offset?.endsWith(' low') && Boolean(offsets[key]);
  useEffect(() => {
    if (!clip) return;
    function handleKey(event) {
      if (event.repeat || event.ctrlKey || event.altKey || event.metaKey || event.defaultPrevented ||
          event.target.closest?.('input, select, textarea, [contenteditable=true], [role=tablist]')) return;
      switch (event.key.toLowerCase()) {
        case ' ': play(index); break;
        case 'arrowright': play(index + 1); break;
        case 'l': if (canMarkLow) mark('yep, low'); break;
        case '?': mark('not sure'); break;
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
        <Button size="sm" variant="outline" onClick={choose}>All reels</Button>
      </div>
      {clip ? (
        <div className="loop-player">
          <div>
            <h3 aria-live="polite">{index + 1} of {reel.clips.length} · {formatMapTitle(clip.map_id)} · {clipName(clip)}</h3>
            <div className="loop-frame">
              {map && (
                <Suspense fallback={null}>
                  <Viewer token={token} maps={maps} matches={matches} mapMeta={map} matchId={clip.match_id}
                    initialClip={clip} initialMode="study" playlist={playlist} />
                </Suspense>
              )}
              {(!map || status) && <div className="loop-status" role="status">{map ? status : 'Map unavailable. Choose another clip.'}</div>}
            </div>
            <div className="loop-actions loop-keys">
              <Button variant="ghost" onClick={() => play(index)}><kbd>Space</kbd> replay</Button>
              <Button variant="ghost" onClick={() => play(index + 1)}><kbd>→</kbd> next</Button>
              <Button variant="ghost" disabled={!canMarkLow} aria-pressed={marks[key] === 'yep, low'} onClick={() => mark('yep, low')}><kbd>L</kbd> yep, low</Button>
              <Button variant="ghost" aria-pressed={marks[key] === 'not sure'} onClick={() => mark('not sure')}><kbd>?</kbd> not sure, send to Week</Button>
              <Button variant="ghost" onClick={() => open(clip)}><kbd>Esc</kbd> open full Fight Study</Button>
            </div>
          </div>
          <div className="loop-queue">
            {reel.clips.map((item, i) => {
              const id = clipKey(item);
              return (
                <Button key={id} variant="outline" aria-current={index === i ? 'step' : undefined} onClick={() => play(i)}>
                  <span>{clipName(item)}</span>
                  <strong>{marks[id] || offsets[id] || sightOffset(item)}</strong>
                </Button>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="loop-actions">
          <strong>Reel complete</strong>
          <Button variant="outline" onClick={() => play(0)}>Watch again</Button>
        </div>
      )}
    </Card>
  );
}
