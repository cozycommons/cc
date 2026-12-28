import React, { useEffect, useId, useRef, useState } from 'react';
import {
  ArrowRight, ChevronLeft, ChevronRight, Cloud, CloudDrizzle, CloudRain, CloudRainWind, RefreshCw, Snowflake, Sun, ThermometerSnowflake,
} from 'lucide-react';
import { hasPassed } from './Conditions.jsx';
import { getJson, mins, useNow } from './live.js';

const HOURS = Array.from({ length: 24 }, (_, h) => h);
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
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

// What an hour does to the station. A small or lopsided-by-chance difference is steady.
export function flowOf(into, out) {
  const net = into - out;
  if (Math.abs(net) < 1.5 || Math.abs(net) < 0.2 * (into + out)) return 'steady';
  return net > 0 ? 'filling' : 'draining';
}

const PARTS = [['nights', 0, 5], ['mornings', 5, 12], ['afternoons', 12, 17], ['evenings', 17, 24]];

function hourSpan(from, to) {
  const [a, b] = [hourName(from), hourName(to)];
  return a.slice(-2) === b.slice(-2) ? `${a.slice(0, -3)}–${b}` : `${a}–${b}`;
}

// The part of the day a station fills or drains most, and by how many bikes. A few bikes gone
// before 7 AM are not a morning that drains.
function strongestPart(trips, flow) {
  const sums = PARTS.map(([name, from, to]) => {
    const hours = HOURS.slice(from, to).filter((h) => flowOf(trips.into[h], trips.out[h]) === flow);
    const early = name === 'mornings' && hours.every((h) => h < 7);
    return { name: early ? 'early mornings' : name, from: hours[0] ?? from, flow, bikes: hours.reduce((sum, h) => sum + Math.abs(trips.into[h] - trips.out[h]), 0) };
  });
  return sums.reduce((a, b) => (b.bikes > a.bikes ? b : a));
}

// A normal day in one line: when it is busiest and how busy, then which way the bikes go.
// `usually` marks the numbers as an ordinary day's, for when the chart below shows other weather.
export function habit(trips, day = 'today', usually = false) {
  const total = HOURS.map((h) => trips.into[h] + trips.out[h]);
  const peak = Math.max(...total);
  if (peak < 2) return `Quiet ${day} · ${usually ? 'normally ' : ''}under 2 rides/hr`;
  const top = total.indexOf(peak);
  let from = top, to = top + 1;
  while (from > 0 && total[from - 1] >= peak * 0.75) from -= 1;
  while (to < 24 && total[to] >= peak * 0.75) to += 1;
  const busiest = `${to - from > 18 ? 'Busy around the clock' : `Busiest ${hourSpan(from, to)}`} (${usually ? 'normally ' : ''}~${activity(trips.into[top], trips.out[top]).rate})`;
  const [strong, weak] = ['draining', 'filling'].map((flow) => strongestPart(trips, flow)).sort((a, b) => b.bikes - a.bikes);
  if (!strong.bikes) return `${busiest} · steady all day`;
  // A trickle back beside a rush out is not worth a clause.
  const said = weak.bikes >= strong.bikes / 4 && weak.name !== strong.name ? [strong, weak].sort((a, b) => a.from - b.from) : [strong];
  return `${busiest} · ${said.map((part) => `${part.flow === 'filling' ? 'fills' : 'drains'} ${part.name}`).join(', ')}`;
}

// The usual wait for the next bike or dock at an hourly rate, as people say it.
export const usualWait = (rate, rare = 'rarely refills') => (rate > 0 && 60 / rate <= RARE_MIN ? `~${mins(60 / rate)}` : rare);
const waitFor = (into, out, need) => (need === 'dock' ? usualWait(out, 'rarely opens') : usualWait(into));
const isTime = (wait) => wait.startsWith('~');

// "~10 min if full" reads as a wait; "~2 hr if full" could be a time limit, so hours say the word.
const spelled = (wait) => (wait.endsWith(' hr') ? `${wait} wait` : wait);

// A wait only happens at an empty station, or a full one for a dock, so no time goes without its "if".
const waitIf = (wait, need) => (isTime(wait) ? `${spelled(wait)} ${need === 'dock' ? 'if full' : 'if empty'}` : wait);

// The wait for what the rider needs. An e-bike rider gets the one for a bike, marked as any bike:
// rides are not split by kind. With no need picked (Explore), both when they are far apart.
export function waits(into, out, need) {
  const bike = usualWait(into), dock = usualWait(out), wait = waitIf(waitFor(into, out, need), need);
  if (need === 'ebike') return [isTime(wait) ? `${wait} (any bike)` : wait];
  const apart = !need && isTime(bike) && isTime(dock) && Math.max(into, out) >= 1.5 * Math.min(into, out);
  return apart ? [waitIf(bike, 'bike'), waitIf(dock, 'dock')] : [wait];
}

const short = (wait) => wait.replace(' min', 'm').replace(' hr wait', 'h');
export const waitLine = (list) => (list.length > 1 ? list.map(short).join(' · ') : list[0]);

// The parts are rounded first, so they always add up to the total beside them.
function activity(into, out) {
  const round = (n) => (into + out < 10 ? Math.round(n * 10) / 10 : Math.round(n));
  const [ins, outs] = [round(into), round(out)];
  const total = Math.round((ins + outs) * 10) / 10;
  return { ins, outs, rate: `${total} ${total === 1 ? 'ride' : 'rides'}/hr` };
}

// Not a day of the week: today, when a holiday rides like a weekend. It follows Sunday in the week.
const HOLIDAY = 7;
const dayName = (day) => DAY_NAMES[day] ?? 'Today';
const shortDay = (day) => DAY_NAMES[day]?.slice(0, 3) ?? 'Today';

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

const WAIT_NOTES = {
  bike: 'a bike when the station is empty', ebike: 'any bike when the station is empty', dock: 'a dock when the station is full',
  either: 'a bike when the station is empty, or a dock when it is full',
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

const W = 360, H = 196, LEFT = 26, STEP = (W - LEFT - 2) / 24, TOP = 20, BOTTOM = 168;
// Easy numbers to halve. Half of all stations never reach 2 an hour on a Sunday, so the scale starts low.
const TOPS = [1, 2, 4, 6, 8, 10, 12, 14, 16, 20, 24, 30, 40, 50, 60, 80, 100, 120, 160, 200, 240, 300, 400];
const scaleTop = (peak) => TOPS.find((t) => t >= peak) ?? Math.ceil(peak / 100) * 100;

function bar(x, n, top) {
  const height = (n / top) * (BOTTOM - TOP);
  if (height < 0.3) return '';
  const w = STEP - 3, r = Math.min(3.5, height), edge = BOTTOM - height;
  return `M${x} ${BOTTOM}V${edge + r}Q${x} ${edge} ${x + r} ${edge}H${x + w - r}Q${x + w} ${edge} ${x + w} ${edge + r}V${BOTTOM}Z`;
}

// One day, hour by hour: a bar for the bikes coming and going, colored by which way they go. Colors
// follow the normal day, so weather shrinks a bar without repainting it.
function DayChart({ day, trips, flows, factor, need, hour, nowHour, onHour }) {
  const [hover, setHover] = useState(null);
  const touch = useRef(null);
  const total = HOURS.map((h) => trips.into[h] + trips.out[h]);
  // The day's own scale, so a quiet Sunday still fills it. Bad weather leaves it alone.
  const top = scaleTop(Math.max(...total) * Math.max(1, factor));
  const shown = hover ?? hour;
  const about = (h) => {
    const into = trips.into[h] * factor, out = trips.out[h] * factor;
    const { ins, outs, rate } = activity(into, out);
    return {
      when: `${shortDay(day)} ${hourName(h)}${h === nowHour ? ' (now)' : ''}`, list: waits(into, out, need),
      moves: ins + outs ? `${rate} · ${flows[h]} (${ins} in, ${outs} out)` : 'Almost no rides',
    };
  };
  const { when, list, moves } = about(shown);
  const wait = waitLine(list);
  const chosen = about(hour);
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
  const y = (v) => BOTTOM - (v / top) * (BOTTOM - TOP);
  return (
    <figure className="bk-tod">
      <div className="bk-tod__plot" role="slider" tabIndex={0} aria-label={`Hour of ${dayName(day).replace('Today', 'today')}`}
        aria-valuemin={0} aria-valuemax={23} aria-valuenow={hour} aria-valuetext={[chosen.when, chosen.moves.replace(' · ', ', '), ...chosen.list].join(', ')} onKeyDown={onKey}
        onPointerDown={(e) => { touch.current = { x: e.clientX, y: e.clientY }; }} onPointerMove={onMove}
        onPointerLeave={() => { touch.current = null; setHover(null); }} onClick={(e) => pick(hourAt(e))}>
        <svg viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
          <rect className="bk-tod__pick" x={x(shown)} y={TOP - 6} width={STEP} height={BOTTOM - TOP + 6} rx="4" />
          {[top, top / 2, 0].map((v) => (
            <g key={v}>
              <line className="bk-grid" x1={LEFT} x2={W - 2} y1={y(v)} y2={y(v)} />
              <text className="bk-tod__axis" x={LEFT - 6} y={y(v) + 4} textAnchor="end">{v}</text>
            </g>
          ))}
          <text className="bk-tod__axis" x={LEFT} y={9}>rides/hr</text>
          {HOURS.map((h) => (
            <g key={h}>
              {factor < 1 && <path className="bk-tod__usual" d={bar(x(h) + 1.5, total[h], top)} />}
              <path className={`bk-tod__bar is-${flows[h]}${h === shown ? ' is-shown' : ''}`} d={bar(x(h) + 1.5, total[h] * factor, top)} />
            </g>
          ))}
          {nowHour != null && <circle className="bk-tod__now" cx={x(nowHour + 0.5)} cy={BOTTOM + 7} r="2.75" />}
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
          <span className={`bk-tod__lead${wait.length > 16 ? ' is-long' : ''}`}><b>{when}</b><i> · </i><b>{wait}</b></span>
          <span>{moves}</span>
        </p>
        <button type="button" className="bk-tod__step" aria-label="Next hour" disabled={hour === 23} onClick={() => pick(hour + 1)}>
          <ChevronRight size={18} aria-hidden="true" />
        </button>
      </figcaption>
    </figure>
  );
}

// Monday to Sunday by hour, darker where more bikes come and go.
function WeekHeatmap({ week, factor, day, hour, today, nowHour, note, onPick }) {
  const peak = Math.max(1, ...week.slice(0, 7).flatMap((d) => HOURS.map((h) => d.into[h] + d.out[h])));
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
                const into = trips.into[h] * factor, out = trips.out[h] * factor;
                const label = `${shortDay(d)} ${hourName(h)}: ${activity(into, out).rate}, ${flowOf(trips.into[h], trips.out[h])}`;
                const mark = d === day && h === hour ? ' is-pick' : d === today && h === nowHour ? ' is-now' : '';
                return (
                  <td key={h} className={`bk-week__cell${mark}`} title={label} aria-label={label}
                    style={{ '--level': `${Math.min(100, Math.round(((into + out) / peak) * 100))}%` }} onClick={() => onPick(d, h)} />
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="bk-week__scale"><span>Quiet</span><i aria-hidden="true" /><span>Busy ({Math.round(peak)}/hr)</span></p>
    </section>
  );
}

const TITLES = {
  freezing: 'Dry, below 32°F', snow: 'Snow above 32°F', freezing_snow: 'Snow below 32°F', after_snow: 'Snow on the ground',
};
const ICONS = {
  clear: Sun, drizzle: CloudDrizzle, rain: CloudRain, heavy_rain: CloudRainWind, freezing: ThermometerSnowflake,
  snow: Snowflake, freezing_snow: Snowflake, after_snow: Snowflake,
};
const NORMAL = { key: 'typical', name: 'Normal', factor: 1, Icon: Sun };
const midSentence = (label) => label.toLowerCase().replace('°f', '°F');
const cut = (factor) => 100 - Math.round(factor * 100);
const change = (factor) => (cut(factor) ? `${cut(factor) > 0 ? '−' : '+'}${Math.abs(cut(factor))}%` : '0%');
const slower = (factor) => `~${(1 / factor).toFixed(1)}× waits`;

// The few conditions worth a button. Live joins them only when this hour's weather is unusual.
export function weatherChoices({ live, scenarios }) {
  const find = (...keys) => keys.map((key) => scenarios.find((s) => s.key === key)).find(Boolean);
  const pills = [['Rain', find('rain')], ['Heavy', find('heavy_rain')], ['<32°F', find('freezing')], ['Snow', find('freezing_snow', 'snow')]];
  return [
    NORMAL,
    ...(live?.unusual ? [{ ...live, key: 'live', name: 'Live', Icon: ICONS[scenarios.find((s) => s.label === live.label)?.key] ?? Cloud }] : []),
    ...pills.filter(([, s]) => s).map(([name, s]) => ({ ...s, name, Icon: ICONS[s.key] })),
  ];
}

// What a condition does to rides, and so to waits, in a few words.
export function impact({ key, label, factor, ...weather }) {
  const falling = /^(drizzle|rain|heavy rain|snow, )/i.exec(label) && (label.startsWith('Snow') ? 'snow' : 'rain');
  const title = key !== 'live' ? TITLES[key] ?? label
    : falling && hasPassed(weather) ? `Earlier ${falling}` : `Now: ${midSentence(label)}`;
  const pct = cut(factor);
  if (Math.abs(pct) < 5) return `${title} · about as many rides as usual`;
  return `${title} · ${Math.abs(pct)}% ${pct > 0 ? 'fewer' : 'more'} rides (${slower(factor)})`;
}

// Rain and snow in a line, for a rider who has picked neither.
export function outlook(scenarios) {
  const by = Object.fromEntries(scenarios.map((s) => [s.key, s.factor]));
  const snow = [by.snow, by.freezing_snow].filter(Boolean).map(cut).sort((a, b) => a - b);
  const said = [
    by.rain && `rain cuts rides by ~${cut(by.rain)}% (${slower(by.rain)})`,
    snow.length > 0 && `snow ${by.rain ? '' : 'cuts rides '}by ~${[...new Set(snow)].join('–')}%`,
  ].filter(Boolean).join(', ');
  return said && `${said[0].toUpperCase()}${said.slice(1)}.`;
}

function Weather({ weather, choices, chosen, onPick, trips, day, hour, need, stale, onRetry }) {
  const live = choices.find((c) => c.key === 'live');
  const normal = chosen === NORMAL;
  const slot = `${shortDay(day)} ${hourName(hour)}`;
  const before = waitFor(trips.into[hour], trips.out[hour], need);
  const after = waitFor(trips.into[hour] * chosen.factor, trips.out[hour] * chosen.factor, need);
  const now = weather.live;
  const title = !normal ? impact(chosen) : live ? impact(live)
    : now?.temp_f != null ? `Now in NYC: ${now.temp_f}°F, ${now.summary} · normal ride volume` : 'Normal conditions';
  const said = need === 'ebike' && isTime(after) ? `${spelled(after)} for any bike if empty` : waitIf(after, need);
  const detail = !normal ? null : live ? 'Tap Live to see it on the chart.' : outlook(weather.scenarios);
  return (
    <section className="bk-wx" aria-label="Weather impact">
      <div className="bk-hours__head"><h3>Weather impact</h3><span>Tap to preview</span></div>
      <div className="bk-wx__pills" role="group" aria-label="Preview weather">
        {choices.map((c) => (
          <button key={c.key} type="button" className={`bk-wx__pill${c === live ? ' is-live' : ''}`}
            aria-label={c === live ? undefined : TITLES[c.key] ?? c.label} aria-pressed={c === chosen} onClick={() => onPick(c.key)}>
            <c.Icon size={20} aria-hidden="true" />{c.name}
          </button>
        ))}
      </div>
      <div className="bk-wx__impact" role="status">
        <b>{title}</b>
        <span>
          {detail ?? (before === after ? `${slot}: ${said}${isTime(after) ? ', as usual' : ' in any weather'}` : (
            <>{slot}: <strong>{said}</strong> (vs {before} normal)</>
          ))}
        </span>
      </div>
      {stale && (
        <p className="bk-wx__stale">
          Live weather did not refresh, so it is left out. <button type="button" className="bk-hours__now" onClick={onRetry}>Retry</button>
        </p>
      )}
      <details className="bk-wx__all">
        <summary>All weather conditions</summary>
        <table>
          <thead><tr><th scope="col">Weather</th><th scope="col">Rides</th><th scope="col">Waits</th></tr></thead>
          <tbody>
            {weather.scenarios.map((s) => (
              <tr key={s.key} className={s.key === chosen.key ? 'is-pick' : undefined}>
                <th scope="row">{s.label}</th><td>{change(s.factor)}</td><td>{(1 / s.factor).toFixed(1)}×</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="cc-caption">Against a normal hour, over a year of rides.</p>
      </details>
    </section>
  );
}

// When a station usually empties or fills, by day, hour and weather. Left alone it opens on now.
// `picks` and `onPicks` keep the day, hour and weather chosen when it unmounts. Explore drives the
// hour and the day type with its own controls: `hour`/`onHour`, `weekend`/`onDay`.
export default function StationHours({
  station, need = null, picks = null, onPicks = null, weekend = null, hour = null, onHour, onDay, onExplore,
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
  const choices = weather ? weatherChoices(weather) : [NORMAL];
  // Live weather can end while it is picked: back to normal then.
  const chosen = choices.find((c) => c.key === picked.condition) ?? NORMAL;
  const factor = chosen.factor;
  const trips = week[day];
  const nowHour = day === today ? clock.hour : null;
  const flows = HOURS.map((h) => flowOf(trips.into[h], trips.out[h]));
  const directional = flows.some((flow) => flow !== 'steady');
  const season = body.season;
  const seasonPct = season && Math.round(season.factor * 100);
  return (
    <div className="bk-hours">
      <div className="bk-hours__head">
        <h3>Typical by hour</h3>
        {chosen !== NORMAL && <span className="bk-hours__badge">{chosen.name} · {change(factor)}</span>}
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
        <p className="bk-hours__habit">{habit(trips, day === today ? 'today' : `${DAY_NAMES[day]}s`, chosen !== NORMAL)}</p>
        <DayChart day={day} trips={trips} flows={flows} factor={factor} need={need} hour={at} nowHour={nowHour} onHour={pickHour} />
        {(directional || factor < 1) && (
          <ul className="bk-legend bk-tod__legend">
            {directional && ['steady', 'filling', 'draining'].map((flow) => <li key={flow}><i className={`is-${flow}`} />{flow[0].toUpperCase()}{flow.slice(1)}</li>)}
            {factor < 1 && <li><i className="is-usual" />Normal weather</li>}
          </ul>
        )}
      </div>
      {weather && (
        <Weather weather={weather} choices={choices} chosen={chosen} onPick={(key) => pick({ condition: key })} trips={trips} day={day} hour={at} need={need}
          stale={Boolean(failed)} onRetry={retry} />
      )}
      <WeekHeatmap week={week} factor={factor} day={day} hour={at} today={today} nowHour={clock.hour}
        note={body.granularity === 'weekday_weekend' ? 'Mon–Fri rows are one average' : null}
        onPick={(d, h) => { pickDay(d); if (h != null) pickHour(h); }} />
      <p className="cc-caption">
        Averages from a year of rides, not live counts or van moves. Waits are for {WAIT_NOTES[need] ?? WAIT_NOTES.either}. Weather effects are citywide.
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
