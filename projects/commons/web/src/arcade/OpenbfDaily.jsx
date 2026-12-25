import React, { useCallback, useEffect, useState } from 'react';
import { useOnReturn } from './codLobby.jsx';

export default function OpenbfDaily({ request, session, busy, onPlay }) {
  const [daily, setDaily] = useState(null);
  const load = useCallback(async () => setDaily(await request('openbf/daily')), [request]);
  useOnReturn(session, load);
  // Some seconds late, so that a clock that runs ahead does not ask for the day that is ending.
  const endsAt = daily?.ends_at;
  useEffect(() => {
    if (!endsAt) return undefined;
    const timer = setTimeout(() => load().catch(() => {}), Math.max(new Date(endsAt) - Date.now(), 0) + 5000);
    return () => clearTimeout(timer);
  }, [endsAt, load]);
  if (!daily?.play) return null;

  const { title, text, map_label, mode_label, minutes, scores, players, play } = daily;
  const ends = new Date(daily.ends_at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const mine = scores.find((row) => row.me);
  return (
    <section className="halo-card" aria-label="Today’s battle">
      <h2>Today’s battle</h2>
      <p><strong>{title}</strong>, {map_label}{mode_label !== 'XL' && ` (${mode_label})`}. {text}</p>
      {scores.length > 0 ? (
        <ol className="openbf-daily-scores" aria-label="Best scores today">
          {scores.map(({ place, me, name, score, kills }) => (
            <li key={place} value={place} aria-current={me || undefined}>
              <div>
                <span>{me ? 'You' : name}</span>
                <strong>{score}</strong>
                <small>{kills == null ? '' : kills === 1 ? '1 kill' : `${kills} kills`}</small>
              </div>
            </li>
          ))}
        </ol>
      ) : <p>Nobody has fought it yet. The first score is yours to set.</p>}
      <p>
        {minutes} minutes, the same for everyone. Your most points in one battle count, until {ends}.
        {players > scores.length && ` ${players} people have played today.`}
      </p>
      <button type="button" className="halo-btn halo-btn-gold" onClick={() => onPlay(play)} disabled={busy}>
        {mine ? 'Beat your score' : 'Play today’s battle'}
      </button>
    </section>
  );
}
