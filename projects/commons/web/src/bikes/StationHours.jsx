import React, { useEffect, useId, useRef, useState } from 'react';
import { ArrowRight, ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { getJson, mins, useNow } from './live.js';

const HOURS = Array.from({ length: 24 }, (_, h) => h);
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const PARTS = ['Night', 'Morning', 'Afternoon', 'Evening'];
const TICKS = [[0, '12a'], [6, '6a'], [12, '12p'], [18, '6p'], [23, '11p']];
const hourName = (h) => `${h % 12 || 12} ${h % 24 < 12 ? 'AM' : 'PM'}`;
// Longer than this and the API stops giving a wait: a refill within the hour is under 10% likely.
const RARE_MIN = 570;

// The hour and weekday (Monday 0) now where the docks are, wherever this device's clock is set.
export function newYorkNow(at = Date.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'long', hour: 'numeric', hourCycle: 'h23',
  }).formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  return { day: DAY_NAMES.indexOf(parts.weekday), hour: Number(parts.hour) };
}

// Whole bikes, the same distance from zero both ways.
const whole = (n) => (Math.round(Math.abs(n)) ? Math.sign(n) * Math.round(Math.abs(n)) : 0);
const partTotals = (net) => PARTS.map((_, i) => whole(net.slice(i * 6, i * 6 + 6).reduce((a, b) => a + b, 0)));

// The strongest run of hours moving one way, at a quarter of its peak or more: [first hour, hour after the last, bikes in all].
export function strongestRun(net, sign) {
  const floor = Math.max(0.05, 0.25 * Math.max(...net.map((n) => n * sign)));
  let best = null, run = null;
  net.forEach((n, h) => {
    if (n * sign >= floor) {
      run = run ? [run[0], h + 1, run[2] + n * sign] : [h, h + 1, n * sign];
      if (!best || run[2] > best[2]) best = run;
    } else run = null;
  });
  return best;
}

const bikes = (n) => `about ${n} bike${n === 1 ? '' : 's'}`;
const PART_TIMES = ['at night', 'in the morning', 'in the afternoon', 'in the evening'];

// One day in a sentence, from its trips at the weather `factor` shown. It rounds as the totals
// over the chart do, so it never calls a day quiet that they show gaining or losing a bike.
export function habit(trips, factor = 1) {
  const net = HOURS.map((h) => (trips.into[h] - trips.out[h]) * factor);
  const runs = [[-1, 'loses'], [1, 'gains']].map(([sign, word]) => [word, strongestRun(net, sign)]).filter(([, run]) => run && whole(run[2]));
  const most = Math.max(...runs.map(([, run]) => run[2]));
  // A trickle back beside a rush out is not worth a clause.
  const said = runs.filter(([, run]) => run[2] >= most / 10)
    .map(([word, run]) => `${word} bikes ${hourName(run[0])}–${hourName(run[1])} (${bikes(whole(run[2]))})`);
  if (said.length) return `Usually ${said.join(' and ')}.`;
  const drifts = partTotals(net).map((n, i) => n && `${n > 0 ? 'gains' : 'loses'} ${bikes(Math.abs(n))} ${PART_TIMES[i]}`).filter(Boolean);
  if (drifts.length) return `Usually ${drifts.join(' and ')}.`;
  const busiest = Math.max(...HOURS.map((h) => Math.max(trips.into[h], trips.out[h]) * factor));
  return `${busiest < 2 ? 'Quiet station' : 'As many bikes come as go'}: changes by under 1 bike an hour.`;
}

// The usual wait for the next bike or dock at an hourly rate, as people say it.
export const usualWait = (rate, rare = 'rarely refills') => (!(rate > 0) ? 'no usual wait' : 60 / rate <= RARE_MIN ? `~${mins(60 / rate)}` : rare);

const tone = (n) => (Math.abs(n) < 0.05 ? '' : n > 0 ? 'is-in' : 'is-out');
const flow = (n) => (tone(n) ? `${n > 0 ? 'Gains' : 'Loses'} ${Math.abs(n).toFixed(1)}/hr` : 'Balanced');

// Not a day of the week: today, when a holiday rides like a weekend. It follows Sunday in the week.
const HOLIDAY = 7;
const dayName = (day) => DAY_NAMES[day] ?? 'Today';

// Seven days of trips in and out at this month's pace, whatever shape the API answered in, then a holiday's.
export function typicalWeek(body) {
  const season = body.season?.factor ?? 1;
  const days = body.days ?? DAY_NAMES.map((_, d) => {
    const from = d >= 5 ? 24 : 0;
    return { departures: body.departures.slice(from, from + 24), arrivals: body.arrivals.slice(from, from + 24) };
  });
  const week = days.map((d) => ({ into: d.arrivals.map((n) => n * season), out: d.departures.map((n) => n * season) }));
  // The live waits read a holiday as a weekend day.
  const weekend = (key) => HOURS.map((h) => (week[5][key][h] + week[6][key][h]) / 2);
  return [...week, { into: weekend('into'), out: weekend('out') }];
}

const GROUP_NOTES = {
  weekday_weekend: 'No averages by day for this station yet: Mon–Fri share one, and Sat–Sun another.',
  fri_split: 'Mon–Thu share one average. Friday has its own, and Sat–Sun share one.',
};

function DayTabs({ day, today, onDay, panel }) {
  // With the holiday open no tab is selected, and the keys start from Monday.
  const focus = day < 7 ? day : 0;
  const onKey = (event) => {
    const next = { ArrowLeft: (focus + 6) % 7, ArrowRight: (focus + 1) % 7, Home: 0, End: 6 }[event.key];
    if (next == null) return;
    event.preventDefault();
    onDay(next);
    event.currentTarget.children[next].focus();
  };
  return (
    <div className="bk-days" role="tablist" aria-label="Day of the week" onKeyDown={onKey}>
      {DAY_NAMES.map((name, d) => (
        <button key={name} type="button" role="tab" className={`bk-days__tab${d === today ? ' is-today' : ''}`}
          aria-label={d === today ? `${name}, today` : name} aria-selected={d === day} aria-controls={panel}
          tabIndex={d === focus ? 0 : -1} onClick={() => onDay(d)}>{name.slice(0, 3)}</button>
      ))}
    </div>
  );
}

const W = 360, H = 186, LEFT = 28, STEP = (W - LEFT - 4) / 24, MID = 100, HALF = 60;
const TOP = MID - HALF, BOTTOM = MID + HALF;

function bar(x, n, top) {
  const height = (Math.abs(n) / top) * HALF;
  if (height < 0.3) return '';
  const w = STEP - 3, r = Math.min(3, height), d = n > 0 ? 1 : -1, edge = MID - d * height;
  return `M${x} ${MID}V${edge + d * r}Q${x} ${edge} ${x + r} ${edge}H${x + w - r}Q${x + w} ${edge} ${x + w} ${edge + d * r}V${MID}Z`;
}

// One day, hour by hour: bars up for bikes gained and down for bikes lost, with a readout to step through.
function DayChart({ day, trips, factor, top, hour, nowHour, onHour }) {
  const [hover, setHover] = useState(null);
  const touch = useRef(null);
  const net = HOURS.map((h) => (trips.into[h] - trips.out[h]) * factor);
  const totals = partTotals(net);
  const shown = hover ?? hour;
  const into = trips.into[shown] * factor, out = trips.out[shown] * factor;
  const hourAt = (event) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (!box.width) return hour;
    const x = ((event.clientX - box.left) / box.width) * W;
    return Math.max(0, Math.min(23, Math.floor((x - LEFT) / STEP)));
  };
  const pick = (h) => { setHover(null); onHour(Math.max(0, Math.min(23, h))); };
  const onMove = (event) => {
    if (event.pointerType !== 'touch') { setHover(hourAt(event)); return; }
    // A sideways drag scrubs the hours; an up or down one scrolls the sheet.
    const from = touch.current;
    if (from && Math.abs(event.clientX - from.x) > Math.max(6, Math.abs(event.clientY - from.y))) onHour(hourAt(event));
  };
  const onKey = (event) => {
    const next = { ArrowLeft: hour - 1, ArrowDown: hour - 1, ArrowRight: hour + 1, ArrowUp: hour + 1, Home: 0, End: 23 }[event.key];
    if (next == null) return;
    event.preventDefault();
    pick(next);
  };
  const x = (h) => LEFT + h * STEP;
  return (
    <figure className="bk-tod">
      <div className="bk-tod__plot" role="slider" tabIndex={0} aria-label={`Hour of ${dayName(day).replace('Today', 'today')}`}
        aria-valuemin={0} aria-valuemax={23} aria-valuenow={hour} aria-valuetext={hourName(hour)} onKeyDown={onKey}
        onPointerDown={(e) => { touch.current = { x: e.clientX, y: e.clientY }; }} onPointerMove={onMove}
        onPointerLeave={() => { touch.current = null; setHover(null); }} onClick={(e) => pick(hourAt(e))}>
        <svg viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
          {PARTS.map((part, i) => {
            const total = totals[i];
            return (
              <g key={part}>
                <rect className={`bk-tod__part${i % 2 ? ' is-alt' : ''}`} x={x(i * 6)} y={0} width={STEP * 6} height={BOTTOM} />
                <text className="bk-tod__label" x={x(i * 6 + 3)} y={13} textAnchor="middle">{part}</text>
                <text className={`bk-tod__total${total > 0 ? ' is-in' : total < 0 ? ' is-out' : ''}`} x={x(i * 6 + 3)} y={28} textAnchor="middle">
                  {total ? `${total > 0 ? '+' : '−'}${Math.abs(total)}` : 'even'}
                </text>
              </g>
            );
          })}
          <rect className="bk-tod__pick" x={x(shown)} y={TOP - 4} width={STEP} height={BOTTOM - TOP + 8} rx="3" />
          {[top, 0, -top].map((v) => (
            <g key={v}>
              <line className="bk-grid" x1={LEFT} x2={W - 4} y1={MID - (v / top) * HALF} y2={MID - (v / top) * HALF} />
              <text className="bk-tod__axis" x={LEFT - 5} y={MID - (v / top) * HALF + 4} textAnchor="end">{v > 0 ? `+${v}` : v < 0 ? `−${-v}` : 0}</text>
            </g>
          ))}
          {HOURS.map((h) => (
            <g key={h}>
              {factor !== 1 && <path className="bk-tod__usual" d={bar(x(h) + 1.5, net[h] / factor, top)} />}
              <path className={`bk-tod__bar ${net[h] > 0 ? 'is-in' : 'is-out'}${h === nowHour ? ' is-now' : ''}`} d={bar(x(h) + 1.5, net[h], top)} />
            </g>
          ))}
          {nowHour != null && (
            <g className="bk-tod__now">
              <line x1={x(nowHour + 0.5)} x2={x(nowHour + 0.5)} y1={TOP - 4} y2={BOTTOM + 4} />
              <circle cx={x(nowHour + 0.5)} cy={BOTTOM + 4} r="3.5" />
            </g>
          )}
          {TICKS.map(([h, label]) => (
            <text key={h} className="bk-tod__axis" x={x(h + 0.5)} y={H - 4} textAnchor="middle">{label}</text>
          ))}
        </svg>
      </div>
      <figcaption className="bk-tod__readout">
        <button type="button" className="bk-tod__step" aria-label="Previous hour" disabled={hour === 0} onClick={() => pick(hour - 1)}>
          <ChevronLeft size={18} aria-hidden="true" />
        </button>
        <p aria-live="polite" aria-atomic="true">
          <span><b>{DAY_NAMES[day]?.slice(0, 3) ?? 'Today'} {hourName(shown)}{shown === nowHour ? ' · now' : ''}</b></span>
          <span><b className={tone(net[shown])}>{flow(net[shown])}</b> · {into.toFixed(1)} in, {out.toFixed(1)} out</span>
          <span><span>If empty: <b>{usualWait(into)}</b></span> · <span>If full: <b>{usualWait(out, 'rarely opens')}</b></span></span>
        </p>
        <button type="button" className="bk-tod__step" aria-label="Next hour" disabled={hour === 23} onClick={() => pick(hour + 1)}>
          <ChevronRight size={18} aria-hidden="true" />
        </button>
      </figcaption>
    </figure>
  );
}

function WeekHeatmap({ week, factor, top, day, hour, today, nowHour, note, onPick }) {
  return (
    <section className="bk-week" aria-label="Typical week">
      <div className="bk-hours__head"><h3>Typical week</h3>{note && <span>{note}</span>}</div>
      <table>
        <thead>
          <tr>
            <td />
            {HOURS.map((h) => <th key={h} scope="col" aria-label={hourName(h)}><span aria-hidden="true">{TICKS.find(([t]) => t === h)?.[1]}</span></th>)}
          </tr>
        </thead>
        <tbody>
          {week.slice(0, 7).map((trips, d) => (
            <tr key={DAY_NAMES[d]} className={d === day ? 'is-day' : undefined}>
              <th scope="row">
                <button type="button" aria-label={`Show ${DAY_NAMES[d]} by hour`} aria-pressed={d === day} onClick={() => onPick(d)}>{DAY_NAMES[d].slice(0, 3)}</button>
              </th>
              {HOURS.map((h) => {
                const net = (trips.into[h] - trips.out[h]) * factor;
                const label = `${DAY_NAMES[d].slice(0, 3)} ${hourName(h)}: ${flow(net).toLowerCase()}`;
                const mark = d === day && h === hour ? ' is-pick' : d === today && h === nowHour ? ' is-now' : '';
                return (
                  <td key={h} className={`bk-week__cell ${tone(net)}${mark}`} title={label} aria-label={label}
                    style={{ '--level': `${Math.min(100, Math.round((Math.abs(net) / top) * 100))}%` }} onClick={() => onPick(d, h)} />
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="bk-week__scale"><span>Loses {top}/hr</span><i aria-hidden="true" /><span>Gains {top}/hr</span></p>
    </section>
  );
}

const SUBJECTS = {
  freezing: 'Dry weather below 32°F', after_snow: 'Snow on the ground', clear: 'Clear weather',
  snow: 'Snow above 32°F', freezing_snow: 'Snow below 32°F',
};
const midSentence = (label) => label.toLowerCase().replace('°f', '°F');

// What a condition does to trips, and so to waits, in a sentence.
export function impact(condition, need = 'bike') {
  const { key, label, factor } = condition;
  const pct = `${Math.round(factor * 100)}% of normal`;
  const wait = `~${(1 / factor).toFixed(1)}×`;
  const kind = need === 'dock' ? 'waits' : 'refill waits';
  const change = factor < 0.95 ? `cuts trips to ${pct}, so ${kind} take ${wait} as long`
    : factor > 1.05 ? `lifts trips to ${pct}, so ${kind} take ${wait} as long`
      : `leaves trips at about ${pct}, so waits barely change`;
  return key === 'live' ? `Right now (${midSentence(label)}) the weather ${change}.` : `${SUBJECTS[key] ?? label} ${change}.`;
}

function Weather({ weather, picked, onPick, trips, hour, need, stale, onRetry }) {
  const { live, scenarios } = weather;
  const choices = [
    { key: 'typical', label: 'Typical', factor: 1 },
    ...(live ? [{ ...live, key: 'live', name: 'Live' }] : []),
    ...scenarios,
  ];
  const chosen = choices.find((c) => c.key === picked) ?? choices[0];
  const dock = need === 'dock';
  const rate = (dock ? trips.out : trips.into)[hour], rare = dock ? 'rarely opens' : 'rarely refills';
  const before = usualWait(rate, rare), after = usualWait(rate * chosen.factor, rare);
  const top = Math.max(1, ...scenarios.map((s) => s.factor));
  return (
    <section className="bk-wx" aria-label="Weather impact">
      <div className="bk-hours__head"><h3>Weather impact</h3><span>Tap to apply it above</span></div>
      <div className="bk-wx__pills" role="group" aria-label="Preview weather">
        {choices.map((c) => (
          <button key={c.key} type="button" className={`bk-wx__pill${c.key === 'live' && c.unusual ? ' is-unusual' : ''}`}
            aria-pressed={c === chosen} onClick={() => onPick(c.key)}>
            <span>{c.name ?? c.label}</span> <b>{Math.round(c.factor * 100)}%</b>
          </button>
        ))}
      </div>
      <p className="bk-wx__scope">Citywide weather effect applied across all hours.</p>
      {stale && (
        <p className="bk-wx__scope">
          Live weather did not refresh, so it is left out. <button type="button" className="bk-hours__now" onClick={onRetry}>Retry</button>
        </p>
      )}
      <p className="bk-wx__impact" role="status">
        {chosen.key !== 'typical' ? impact(chosen, need) : live?.unusual ? impact({ ...live, key: 'live' }, need)
          : 'Percent of normal trips. Fewer trips mean longer waits for a bike or a dock.'}
        {chosen.key !== 'typical' && before !== after
          && ` Here around ${hourName(hour)}, the wait for ${dock ? 'a dock when it is full' : need === 'ebike' ? 'any bike when it is empty' : 'a bike when it is empty'} goes from ${before} to ${after}.`}
      </p>
      <details className="bk-wx__all">
        <summary>How weather affects Citi Bike</summary>
        <table>
          <thead><tr><th scope="col">Weather</th><th scope="col">Trips</th><th scope="col">Waits</th></tr></thead>
          <tbody>
            {scenarios.map((s) => (
              <tr key={s.key} className={s.key === chosen.key ? 'is-pick' : undefined}>
                <th scope="row">{s.label}</th>
                <td><i style={{ width: `${(s.factor / top) * 100}%` }} aria-hidden="true" /><span>{Math.round(s.factor * 100)}%</span></td>
                <td>{(1 / s.factor).toFixed(1)}×</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="cc-caption">Measured against a normal hour, over a year of rides.</p>
      </details>
    </section>
  );
}

// When a station usually empties or fills, by day, hour and weather. Left alone it opens on now.
// `picks` and `onPicks` keep the day, hour and weather chosen when it unmounts. Explore drives the
// hour and the day type with its own controls: `hour`/`onHour`, `weekend`/`onDay`.
export default function StationHours({
  station, need = 'bike', picks = null, onPicks = null, weekend = null, hour = null, onHour, onDay, onExplore,
}) {
  const [state, setState] = useState({ station: null, body: null });
  // 'none' when the station has no history yet, which no retry can fix.
  const [failed, setFailed] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [own, setOwn] = useState({});
  const warmRetry = useRef(null);
  const panel = useId();
  const clock = newYorkNow(useNow(60000));
  // Ask again each hour: the live weather moves on while a sheet stays open.
  const stamp = clock.day * 24 + clock.hour;
  useEffect(() => {
    let current = true;
    const fail = (kind) => {
      setFailed(kind);
      // The averages still hold; an hour-old "live" weather does not.
      setState((s) => (s.station === station && s.body?.weather
        ? { ...s, body: { ...s.body, weather: { ...s.body.weather, live: null } } } : s));
    };
    setFailed(null);
    getJson(`stations/${encodeURIComponent(station)}/hours`).then((body) => {
      if (!current) return;
      if (Array.isArray(body?.arrivals) && Array.isArray(body?.departures)) setState({ station, body });
      else fail('error');
    }, (error) => { if (current) fail(error.message?.startsWith('No trip history') ? 'none' : 'error'); });
    return () => { current = false; };
  }, [station, attempt, stamp]);

  const body = state.station === station ? state.body : null;
  // On a cold server weather cache, `/hours` returns right away with `live: null` while refreshing
  // in the background; check once more shortly so Live appears without waiting an hour.
  const coldKey = `${station}:${stamp}`;
  const needsWarm = Boolean(body?.weather?.scenarios?.length && body.weather.live == null && !failed);
  useEffect(() => {
    if (!needsWarm || warmRetry.current === coldKey) return undefined;
    const timer = setTimeout(() => {
      warmRetry.current = coldKey;
      setAttempt((n) => n + 1);
    }, 3000);
    return () => clearTimeout(timer);
  }, [needsWarm, coldKey]);

  const retry = () => setAttempt((n) => n + 1);
  if (!body && failed === 'none') return <p className="cc-caption" role="status">No trip history for this station yet.</p>;
  if (!body && failed) {
    return (
      <p className="bk-fresh is-warn" role="alert">
        <span>Could not load when this station fills and empties.</span>
        <button type="button" className="bk-fresh__refresh" onClick={retry}>
          <RefreshCw size={16} aria-hidden="true" /> Retry
        </button>
      </p>
    );
  }
  if (!body) return <p className="cc-caption" role="status">Loading typical hours…</p>;

  const picked = picks ?? own;
  const pick = onPicks ?? ((change) => setOwn((s) => ({ ...s, ...change })));
  // The API names the holiday; it is over once the clock here is past that day.
  const holiday = body.now?.day === clock.day && clock.day < 5 ? body.now.holiday : null;
  const today = holiday ? HOLIDAY : clock.day;
  const suits = (d) => d != null && (d !== HOLIDAY || holiday) && (weekend == null || (d >= 5) === Boolean(weekend));
  const day = [picked.day, today, clock.day, weekend ? 5 : 0].find(suits);
  const at = hour ?? picked.hour ?? clock.hour;
  const pickDay = (d) => { pick({ day: d }); onDay?.(d); };
  const pickHour = (h) => { pick({ hour: h }); onHour?.(h); };
  // Unpicked rather than picked, so it keeps up with the clock.
  const backToNow = () => { pick({ day: null, hour: null }); onDay?.(today); onHour?.(clock.hour); };

  const week = typicalWeek(body);
  const weather = body.weather?.scenarios?.length ? body.weather : null;
  const condition = picked.condition ?? 'typical';
  const applied = weather && (condition === 'live' ? weather.live : weather.scenarios.find((s) => s.key === condition));
  const factor = applied?.factor ?? 1;
  // One scale for the whole week, so days compare and bad weather visibly shrinks the bars.
  const peak = Math.max(...week.flatMap((d) => HOURS.map((h) => Math.abs(d.into[h] - d.out[h]))));
  const top = Math.max(1, Math.ceil(peak * Math.max(1, factor)));
  const trips = week[day];
  const nowHour = day === today ? clock.hour : null;
  const season = body.season;
  const seasonPct = season && Math.round(season.factor * 100);
  return (
    <div className="bk-hours">
      <div className="bk-hours__head">
        <h3>Typical by hour</h3>
        {applied && (
          <span className="bk-hours__badge">{condition === 'live' ? `Live: ${midSentence(applied.label)}` : applied.label} · {Math.round(factor * 100)}% of trips</span>
        )}
        {(day !== today || at !== clock.hour) && (
          <button type="button" className="bk-hours__now" onClick={backToNow}>Back to now</button>
        )}
      </div>
      {holiday && (
        <button type="button" className="bk-hours__holiday" aria-pressed={day === HOLIDAY} onClick={() => pickDay(HOLIDAY)}>
          <b>Today ({holiday})</b> <span>rides like a weekend</span>
        </button>
      )}
      <DayTabs day={day} today={today} onDay={pickDay} panel={panel} />
      {GROUP_NOTES[body.granularity] && <p className="bk-hours__note">{GROUP_NOTES[body.granularity]}</p>}
      <div id={panel} role="tabpanel" aria-label={`${dayName(day)} by hour`} className="bk-hours__day">
        <p className="bk-hours__habit">{habit(trips, factor)}</p>
        <DayChart day={day} trips={trips} factor={factor} top={top} hour={at} nowHour={nowHour} onHour={pickHour} />
        <ul className="bk-legend bk-tod__legend">
          <li><i className="is-in" />Gains bikes</li>
          <li><i className="is-out" />Loses bikes</li>
          {factor !== 1 && <li><i className="is-usual" />Normal weather</li>}
          {nowHour != null && <li><i className="is-now" />Now</li>}
        </ul>
      </div>
      {weather && (
        <Weather weather={weather} picked={condition} onPick={(key) => pick({ condition: key })} trips={trips} hour={at} need={need}
          stale={Boolean(failed)} onRetry={retry} />
      )}
      <WeekHeatmap week={week} factor={factor} top={top} day={day} hour={at} today={today} nowHour={clock.hour}
        note={body.granularity === 'weekday_weekend' ? 'Mon–Fri rows are one average' : null}
        onPick={(d, h) => { pickDay(d); if (h != null) pickHour(h); }} />
      <p className="cc-caption">
        Averages from a year of rides, not live counts. Bikes moved by van are not counted.
        {season && ` Scaled to ${season.month}, which runs at ${seasonPct}% of the yearly average.`}
      </p>
      {onExplore && (
        <button type="button" className="bk-hours__explore" onClick={onExplore}>
          Citywide Explore <ArrowRight size={14} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
