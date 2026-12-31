import { useState } from 'react';
import { load, save } from './cooks.js';
import { Sprite } from '../sousvide/Sprites.jsx';
import { calendarUrl, fmtClock } from '../sousvide/SousVideApp.jsx';

const FORGET_MS = 6 * 3600e3; // a cook nobody ended

const clock = (startedAt, minutes) => {
  const time = new Date(startedAt + minutes * 60e3);
  return fmtClock(time.getHours() * 60 + time.getMinutes());
};

export function AlarmLink({ startedAt, moments, early }) {
  return <a className="sv-key sv-key--quiet sv-when__alarm" href={calendarUrl(startedAt, moments, early)}>
    <Sprite name="bell" scale={2} />Set alarms in my calendar</a>;
}

// When to act, once the food is in: clock times, and alarms from the phone's own calendar.
// `moments` ({ at: minutes, label }) are kept as they were at the start, so changing the
// plan mid-cook doesn't move an alarm that's already set.
export default function CookClock({ id, start, moments }) {
  const key = `chefs.${id}.cook`;
  const [cook, setCook] = useState(() => {
    const saved = load(key);
    return saved && Date.now() - saved.startedAt < FORGET_MS ? saved : null;
  });
  const write = (next) => { setCook(next); save(key, next); };
  if (!cook) return <button type="button" className="sv-key sv-key--go"
    onClick={() => write({ startedAt: Date.now(), moments })}>{start}</button>;
  return (
    <section className="sv-when is-cooking" aria-label="Cooking">
      <div className="sv-when__head">
        <span className="cc-label">Cooking since {clock(cook.startedAt, 0)}</span>
        <button type="button" className="sv-key sv-key--quiet" onClick={() => write(null)}>End cook</button>
      </div>
      <ol className="sv-when__list">
        {cook.moments.map((m) => <li key={m.at}><time>{clock(cook.startedAt, m.at)}</time><span>{m.label}</span></li>)}
      </ol>
      <AlarmLink startedAt={cook.startedAt} moments={cook.moments} early={0} />
      <p className="cc-help">They ring with this page closed, if your calendar may send alerts. If you finish early, delete them there.</p>
    </section>
  );
}
