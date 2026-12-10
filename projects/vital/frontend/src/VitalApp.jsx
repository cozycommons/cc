import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@ui-sdk/react/button';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs';
import { ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';

const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
export const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const HOURS = Array.from({ length: 18 }, (_, i) => i + 6);
const REFRESH_MS = 60000;

export const hourLabel = (h) => `${h % 12 || 12} ${h < 12 || h === 24 ? 'AM' : 'PM'}`;

export function newYorkNow(at) {
  if (at) {
    const [y, m, d] = at.slice(0, 10).split('-').map(Number);
    return { day: (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7, hour: Number(at.slice(11, 13)) };
  }
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hourCycle: 'h23',
  }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return { day: DAYS.indexOf(parts.weekday), hour: Number(parts.hour) };
}

export function verdict(people, typical) {
  if (typical == null || typical < 10) return null;
  const ratio = people / typical;
  return ratio > 1.15 ? 'Busier than usual' : ratio < 0.85 ? 'Quieter than usual' : 'About usual';
}

export function quietestAhead(hours, hour, people) {
  const open = Math.max(...hours.filter((v) => v != null)) / 10;
  const ahead = HOURS.filter((h) => h > hour && hours[h] != null && hours[h] >= open);
  if (!ahead.length) return null;
  const best = ahead.reduce((a, b) => (hours[b] < hours[a] ? b : a));
  return people == null || hours[best] < people ? { hour: best, people: hours[best] } : null;
}

function DayChart({ hours, top, nowHour, people, day }) {
  const [hover, setHover] = useState(null);
  const [focused, setFocused] = useState(null);
  const [selected, setSelected] = useState(null);
  const W = 360, H = 190, PAD = { top: 10, right: 4, bottom: 22, left: 30 };
  const step = (W - PAD.left - PAD.right) / HOURS.length;
  const y = (v) => H - PAD.bottom - (v / top) * (H - PAD.top - PAD.bottom);
  const shown = hover ?? focused ?? selected ?? nowHour;
  const hourIndex = HOURS.indexOf(shown);

  function stepHour(direction) {
    const index = hourIndex === -1 ? (direction > 0 ? 0 : HOURS.length - 1) : hourIndex + direction;
    setHover(null);
    setFocused(null);
    setSelected(HOURS[index]);
  }
  return (
    <figure className="vt-chart">
      <div className="vt-chart__plot">
        <svg viewBox={`0 0 ${W} ${H}`} role="group" aria-label={`Typical people by hour on ${DAY_NAMES[day]}`}
          onPointerLeave={() => setHover(null)}>
          {[0, top / 2, top].map((t) => (
            <g key={t}>
              <line className="vt-grid" x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} />
              <text className="vt-axis" x={PAD.left - 6} y={y(t) + 4} textAnchor="end">{Math.round(t)}</text>
            </g>
          ))}
          {HOURS.map((h, i) => {
            const v = hours[h] ?? 0;
            const x = PAD.left + i * step;
            return (
              <g key={h} onPointerEnter={event => { if (event.pointerType !== 'touch') setHover(h); }}>
                <rect className="vt-hit" tabIndex={0} role="img" aria-label={`${hourLabel(h)}: ${hours[h] ?? "no data"}`}
                  onFocus={() => setFocused(h)} onBlur={() => setFocused(null)} x={x} y={PAD.top} width={step} height={H - PAD.top - PAD.bottom} />
                <path className={`vt-bar${h === nowHour ? ' is-now' : ''}${h === shown ? ' is-hover' : ''}`}
                  d={bar(x + 1, y(v), step - 2, H - PAD.bottom - y(v))} />
                {i % 3 === 0 && <text className="vt-axis" x={x + step / 2} y={H - 6} textAnchor="middle">{hourLabel(h)}</text>}
              </g>
            );
          })}
          {nowHour != null && people != null && nowHour >= HOURS[0] && (
            <g className="vt-now">
              <line x1={PAD.left} x2={W - PAD.right}
                y1={y(Math.min(people, top))} y2={y(Math.min(people, top))} />
              <circle cx={PAD.left + (nowHour - HOURS[0] + 0.5) * step} cy={y(Math.min(people, top))} r="5" />
            </g>
          )}
        </svg>
      </div>
      <figcaption className="vt-chart__readout">
        <Button className="vt-chart__step" aria-label="Previous hour" title="Previous hour"
          disabled={hourIndex === 0} focusableWhenDisabled onClick={() => stepHour(-1)}>
          <ChevronLeft size={18} aria-hidden="true" />
        </Button>
        <span aria-live="polite" aria-atomic="true">
          {hourIndex === -1 ? 'Select an hour to see its typical count' : (
            <><b>{hourLabel(shown)}</b> {hours[shown] == null ? 'no data' : `typically ${hours[shown]}`}
              {shown === nowHour && people != null ? `, ${people} now` : ''}</>
          )}
        </span>
        <Button className="vt-chart__step" aria-label="Next hour" title="Next hour"
          disabled={hourIndex === HOURS.length - 1} focusableWhenDisabled onClick={() => stepHour(1)}>
          <ChevronRight size={18} aria-hidden="true" />
        </Button>
      </figcaption>
    </figure>
  );
}
function bar(x, y, w, h) {
  if (h <= 0) return '';
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function useJson(path, every = 0) {
  const [state, setState] = useState({ status: 'loading' });
  const session = useRef(null);
  const refresh = useCallback(() => {
    const current = session.current;
    if (!current) return;
    if (current.pending) return current.pending;
    clearTimeout(current.timer);
    current.lastAttempt = Date.now();
    current.pending = (async () => {
      try {
        const response = await fetch(`/api/vital/${path}`, { signal: current.controller.signal });
        if (!response.ok) throw new Error('VITAL request failed');
        const body = await response.json();
        if (session.current === current) setState(previous => ({
          status: 'ready', data: body, recovered: previous.status === 'error',
        }));
      } catch {
        if (session.current === current) setState(previous => ({
          ...previous,
          status: 'error',
          message: path === 'now' ? 'The VITAL headcount is unavailable right now.' : 'The weekly headcount is unavailable.',
        }));
      } finally {
        current.pending = null;
        if (every && session.current === current) current.timer = setTimeout(current.refreshIfVisible, every);
      }
    })();
    return current.pending;
  }, [every, path]);

  useEffect(() => {
    const current = {
      controller: new AbortController(),
      pending: null,
      timer: undefined,
      lastAttempt: 0,
      refreshIfVisible() {
        if (document.visibilityState === 'visible' && Date.now() - current.lastAttempt >= every) void refresh();
      },
    };
    session.current = current;
    void refresh();
    if (every) document.addEventListener('visibilitychange', current.refreshIfVisible);
    return () => {
      session.current = null;
      current.controller.abort();
      clearTimeout(current.timer);
      document.removeEventListener('visibilitychange', current.refreshIfVisible);
    };
  }, [every, refresh]);

  return { ...state, refresh };
}

const clock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit',
});

function Live({ now, week }) {
  const { people, at, typical } = now.data ?? {};
  const { day, hour } = newYorkNow(at);
  const stale = now.status === 'error';
  const ahead = !stale && at && week && quietestAhead(week.hours[day], hour, people);
  const comparison = verdict(people, typical);
  const updated = at ? `Updated ${clock.format(new Date(at))} ET` : null;
  let announcement = 'Counting…';
  if (stale) {
    announcement = at ? `Live count unavailable. ${people} people last reported. ${updated}.` : 'Live count unavailable.';
  } else if (now.status === 'ready') {
    announcement = [
      now.recovered && 'Live count restored',
      `${people} people now`,
      updated,
      comparison,
    ].filter(Boolean).join('. ') + '.';
  }

  return (
    <section className="vt-live vt-card" aria-label="Right now">
      <p className="vt-sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</p>
      <div className="vt-live__reading">
        {at && (
          <>
            <p className="vt-live__count"><b>{people}</b> {stale ? 'people last reported' : 'people now'}</p>
            {(comparison || typical != null) && (
              <p className="vt-live__compare">
                {comparison && <span className="vt-verdict" data-verdict={comparison}>{comparison}</span>}
                {typical != null && <span>Typical {DAYS[day]} {hourLabel(hour)}: {typical}</span>}
              </p>
            )}
            {ahead && <p>Quietest later today: <b>{hourLabel(ahead.hour)}</b>, about {ahead.people}</p>}
          </>
        )}
        {now.status === 'loading' && <p>Counting…</p>}
        {now.status === 'error' && <p className="vt-alert" role="alert">{now.message}</p>}
      </div>
      <div className="vt-live__actions">
        {at && <time dateTime={at}>{updated}</time>}
        <Button className="vt-refresh" onClick={now.refresh} pendingAnnouncement="Refreshing headcount">
          <RefreshCw size={15} aria-hidden="true" />
          Refresh
        </Button>
      </div>
    </section>
  );
}

function Heatmap({ week, day, setDay, top }) {
  return (
    <section className="vt-card vt-week" aria-labelledby="week-heading">
      <h2 id="week-heading">Typical week</h2>
      <table className="vt-week__grid" aria-labelledby="week-heading">
        <thead>
          <tr>
            <td />
            {HOURS.map(h => (
              <th scope="col" key={h} aria-label={hourLabel(h)}>
                {h % 3 === 0 && <span aria-hidden="true">{`${h % 12 || 12}${h < 12 ? 'a' : 'p'}`}</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {DAYS.map((name, d) => (
            <tr key={name} data-selected={d === day || undefined} onClick={() => setDay(d)}>
              <th scope="row">
                <Button className="vt-week__day" aria-label={`Show ${DAY_NAMES[d]} chart`}
                  aria-pressed={d === day} onClick={event => { event.stopPropagation(); setDay(d); }}>{name}</Button>
              </th>
              {HOURS.map(h => {
                const count = week.hours[d][h];
                const label = `${name} ${hourLabel(h)}: ${count ?? 'no data'}`;
                return (
                  <td key={h} className="vt-week__cell" title={label} aria-label={label}
                    style={{ '--level': `${Math.round((count ?? 0) / top * 100)}%` }} />
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="vt-scale" aria-label={`Heatmap scale from 0 to ${top} people`}><span>0</span><i /><span>{top}</span></div>
    </section>
  );
}

function HourlyTable({ day, hours }) {
  return (
    <Collapsible className="vt-card vt-hourly">
      <CollapsibleTrigger className="vt-hourly__trigger">
        {DAY_NAMES[day]} by hour
        <ChevronDown size={18} aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsiblePanel className="vt-hourly__panel">
        <table className="vt-table" aria-label={`Typical counts on ${DAY_NAMES[day]}`}>
          <thead><tr><th scope="col">Hour</th><th scope="col">Typical</th></tr></thead>
          <tbody>{HOURS.map(h => (
            <tr key={h}><th scope="row">{hourLabel(h)}</th><td>{hours[h] ?? '–'}</td></tr>
          ))}</tbody>
        </table>
      </CollapsiblePanel>
    </Collapsible>
  );
}

export default function VitalApp() {
  const now = useJson('now', REFRESH_MS);
  const week = useJson('week');
  const live = now.status === 'ready' ? now.data : null;
  const current = newYorkNow(live?.at);
  const [picked, setPicked] = useState(null);
  const day = picked ?? current.day;
  const baseline = week.data;
  const top = baseline ? Math.max(1, ...baseline.hours.flat()) : 1;

  return (
    <div className="vt-page">
      <header className="vt-header">
        <a href="https://cozycommons.dev"><ArrowLeft size={16} aria-hidden="true" /> Cozy Commons</a>
      </header>
      <main className="vt-main">
        <h1>VITAL Brooklyn</h1>
        <Live now={now} week={baseline} />
        {week.status === 'error' && <p className="vt-alert" role="alert">{week.message}</p>}
        {baseline && (
          <>
            <section className="vt-card vt-day" aria-labelledby="day-heading">
              <h2 id="day-heading">Typical by hour</h2>
              <Tabs value={DAY_NAMES[day]} onValueChange={name => setPicked(name ? DAY_NAMES.indexOf(name) : null)}>
                <TabsList className="vt-days" aria-label="Day of the week">
                  {DAY_NAMES.map((name, d) => (
                    <TabsTab className="vt-tab" key={name} value={name} aria-label={name}>
                      <span className="vt-sr-only">{name}</span>
                      <span className="vt-tab__short" aria-hidden="true" data-short={DAYS[d]} />
                    </TabsTab>
                  ))}
                </TabsList>
                {DAY_NAMES.map((name, d) => (
                  <TabsPanel className="vt-day__panel" key={name} value={name}>
                    {d === day && (
                      <DayChart hours={baseline.hours[d]} day={d}
                        top={Math.max(top, d === current.day ? live?.people ?? 0 : 0)}
                        nowHour={d === current.day ? current.hour : null}
                        people={d === current.day ? live?.people : null} />
                    )}
                  </TabsPanel>
                ))}
              </Tabs>
            </section>
            <Heatmap week={baseline} day={day} setDay={setPicked} top={top} />
            <HourlyTable day={day} hours={baseline.hours[day]} />
            <footer className="vt-provenance">
              Based on {baseline.samples.toLocaleString('en-US')} readings · {baseline.from} – {baseline.to} · VITAL Brooklyn, 221 N 14th St
              <span>Counts include the roof, patio and classes.</span>
            </footer>
          </>
        )}
      </main>
    </div>
  );
}
