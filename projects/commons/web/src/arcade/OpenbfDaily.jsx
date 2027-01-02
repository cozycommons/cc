import React, { useCallback, useEffect, useState } from 'react';
import { useOnReturn } from './codLobby.jsx';
import { MAP_INFO } from './openbfMaps.js';

export default function OpenbfDaily({ request, session, busy, onPlay }) {
  const [daily, setDaily] = useState();
  const [asked, setAsked] = useState(false);
  const load = useCallback(async () => {
    setAsked(true);
    const next = await request('openbf/daily').catch((err) => { setDaily((last) => last || null); throw err; });
    setDaily(next);
  }, [request]);
  useOnReturn(session, load);
  // Some seconds late, for a clock that runs ahead, and each minute after that until the new day is there.
  const endsAt = daily?.ends_at;
  useEffect(() => {
    if (!endsAt) return undefined;
    let timer;
    const ask = (wait) => {
      timer = setTimeout(() => {
        load().catch(() => {});
        ask(60000);
      }, wait);
    };
    ask(Math.max(new Date(endsAt) - Date.now(), 0) + 5000);
    return () => clearTimeout(timer);
  }, [endsAt, load]);
  // What is below waits for this: the card would push a button away from under the pointer.
  if (daily === undefined) return <i className={asked ? 'openbf-daily-asked' : 'openbf-daily-wait'} hidden />;
  if (!daily?.play) return null;

  const { title, text, map_label, mode_label, minutes, scores, players, play } = daily;
  const ends = new Date(daily.ends_at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const mine = scores.find((row) => row.me);
  return (
    <section className="halo-card" aria-label="Today’s battle">
      {Object.hasOwn(MAP_INFO, play.map) && <img className="openbf-daily-art" src={MAP_INFO[play.map].art} alt="" aria-hidden="true" loading="lazy" decoding="async" width="640" height="360" />}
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
