import React from 'react';
import {
  CalendarDays, ChevronDown, Cloud, CloudDrizzle, CloudFog, CloudLightning, CloudMoon, CloudRain, CloudSun, Moon, Snowflake, Sun,
  TriangleAlert,
} from 'lucide-react';

const SKIES = {
  Clear: [Sun, 'sun', Moon], 'Mostly clear': [Sun, 'sun', Moon], Dry: [Sun, 'sun', Moon], 'Partly cloudy': [CloudSun, 'sun', CloudMoon],
  Cloudy: [Cloud, 'cloud'], Fog: [CloudFog, 'cloud'], Drizzle: [CloudDrizzle, 'rain'], Rain: [CloudRain, 'rain'],
  'Heavy rain': [CloudRain, 'rain'], Snow: [Snowflake, 'rain'], Storm: [CloudLightning, 'rain'],
};
const CAUSES = {
  drizzle: 'Drizzle', rain: 'Rain', heavy_rain: 'Heavy rain', freezing: 'Freezing cold', snow: 'Snow', freezing_snow: 'Snow',
  after_snow: 'Snow on the ground',
};
const FALLING = { drizzle: 'rain', rain: 'rain', heavy_rain: 'rain', snow: 'snow', freezing_snow: 'snow' };
const STALE_MS = 60 * 60 * 1000;
const capital = (word) => `${word[0].toUpperCase()}${word.slice(1)}`;
const degrees = (value) => `${value}°`;

const isWet = ({ summary }) => SKIES[summary]?.[1] === 'rain';

// Whether the rain or snow an hour's rides count has stopped, though the hour is not over.
export const hasPassed = (weather) => weather.summary != null && weather.next_precip?.state !== 'active' && !isWet(weather);

function SkyIcon({ hour, size }) {
  const [Day, tone, Night] = SKIES[hour.summary] ?? SKIES.Cloudy;
  const Icon = hour.is_day === false && Night ? Night : Day;
  return <Icon size={size} className={`is-${hour.is_day === false && Night ? 'cloud' : tone}`} aria-hidden="true" />;
}

// Rides against an average hour, in percent, or 0 while they are about normal.
function rideChange({ weather, factor = weather.factor ?? 1 }) {
  return factor >= 0.9 && factor <= 1.1 ? 0 : Math.round((factor - 1) * 100);
}

// When it gets wet, or stops, short enough for a badge.
function precipBadge({ next_precip: next }) {
  if (next?.state === 'soon') return next.text.includes(' in ~') ? next.text.replace(' min', 'm') : `${capital(next.kind)} ~${next.at}`;
  return next?.state === 'active' ? next.text : null;
}

// Only what changes a ride right now, the most pressing first: a narrow phone drops the last ones.
function cuesOf(conditions, compact) {
  const { weather } = conditions;
  const wet = precipBadge(weather), rides = rideChange(conditions);
  const cues = [
    wet && { key: 'wet', tone: 'wet', text: wet },
    rides < 0 && { key: 'rides', tone: 'slow', text: compact ? 'Slower refills' : `${-rides}% fewer rides` },
    rides > 0 && { key: 'rides', text: `${rides}% more rides` },
    weather.feels_like_f != null && Math.abs(weather.feels_like_f - weather.temp_f) >= 4
      && { key: 'feels', text: `Feels ${degrees(weather.feels_like_f)}` },
    weather.wind_mph >= 10 && { key: 'wind', text: `${weather.wind_mph} mph` },
    (conditions.holiday ?? weather.holiday) && { key: 'holiday', text: 'Holiday' },
  ].filter(Boolean);
  return compact ? cues.slice(0, 2) : cues;
}

function impactNote(conditions) {
  const { weather } = conditions;
  const rides = rideChange(conditions), holiday = conditions.holiday ?? weather.holiday;
  const cause = CAUSES[weather.condition] ?? 'This weather';
  const over = FALLING[weather.condition] && hasPassed(weather);
  return [
    rides < 0 && over && `Earlier ${FALLING[weather.condition]}: ~${-rides}% fewer rides ${weather.at ? 'that' : 'this'} hour.`,
    rides < 0 && !over && `${cause} cuts rides ~${-rides}%, so refills are slower.`,
    rides > 0 && `${cause} lifts rides ~${rides}%.`,
    holiday && `${holiday}: rides like a weekend.`,
  ].filter(Boolean).join(' ');
}

// The panel's own line on rain: what the badge above it leaves out.
function precipNote({ next_precip: next }) {
  if (!next) return null;
  if (next.state === 'active' && next.until) return `${capital(next.kind)} should stop around ${next.until}`;
  return next.state === 'soon' && next.prob != null ? `${next.text} · ${next.prob}% chance` : next.text;
}

// When an old forecast was fetched, in New York time.
function updatedAt({ fetched_at: fetched }) {
  const at = Date.parse(fetched ?? '');
  return Date.now() - at > STALE_MS
    ? new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }) : null;
}

function Hour({ hour }) {
  const chance = hour.precip_prob != null && (hour.precip_prob >= 20 || isWet(hour)) ? `${hour.precip_prob}%` : null;
  return (
    <li>
      <span className="sr-only">{`${hour.label}: ${hour.temp_f}°F, ${hour.summary}${chance ? `, ${chance} chance of rain or snow` : ''}`}</span>
      <span aria-hidden="true">{hour.label.replace(/ ([AP])M$/, '$1')}</span>
      <SkyIcon hour={hour} size={18} />
      <b aria-hidden="true">{degrees(hour.temp_f)}</b>
      {chance && <span className="bk-weather__chance" aria-hidden="true">{chance}</span>}
    </li>
  );
}

// Riding weather in one line, and the next hours one tap below it.
function RidingWeather({ conditions, compact, startOpen }) {
  const { weather } = conditions;
  const cues = cuesOf(conditions, compact), impact = impactNote(conditions);
  // With this much to say, the icon alone says the sky.
  const crowded = cues.length > 2 || (weather.at && cues.length > 0);
  const note = precipNote(weather), updated = updatedAt(weather);
  // Beside the word "Rain", "Until ~6 PM" is enough.
  const said = ({ key, text }) => {
    const kind = weather.next_precip?.kind;
    return key === 'wet' && !crowded && text.startsWith(`${capital(kind)} until`) && weather.summary.toLowerCase().includes(kind)
      ? capital(text.slice(kind.length + 1)) : text;
  };
  const { next_precip: next, next_hours: hours = [] } = weather;
  const stats = [
    weather.feels_like_f != null && ['Feels like', `${weather.feels_like_f}°F`],
    weather.wind_mph != null && ['Wind', `${weather.wind_mph} mph`],
    weather.high_f != null && weather.low_f != null && ['Today', `H ${degrees(weather.high_f)} · L ${degrees(weather.low_f)}`],
  ].filter(Boolean);
  return (
    <details className="bk-weather" open={startOpen || undefined} onToggle={(event) => { if (event.currentTarget.open) event.currentTarget.scrollIntoView?.({ block: 'nearest' }); }}>
      <summary>
        <SkyIcon hour={weather} size={19} />
        {weather.at && <span className="bk-weather__at">{weather.at}</span>}
        <span className="bk-weather__now"><span className="sr-only">New York weather: </span><b>{weather.temp_f}°F</b><span className={crowded ? 'sr-only' : undefined}> · {weather.summary}</span></span>
        <span className="bk-weather__cues">
          {cues.map((cue) => <span key={cue.key} className={`bk-weather__cue${cue.tone ? ` is-${cue.tone}` : ''}`}>{said(cue)}</span>)}
        </span>
        {!cues.length && <span className="bk-weather__more">Forecast</span>}
        <ChevronDown size={16} className="bk-weather__chevron" aria-hidden="true" />
      </summary>
      <div className="bk-weather__panel">
        {stats.length > 0 && (
          <dl>{stats.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
        )}
        {note && <p className={next.state === 'soon' || next.state === 'active' ? 'is-wet' : undefined}>{note}</p>}
        {impact && <p>{impact}</p>}
        {hours.length > 0 && (
          <ol aria-label={`Next ${hours.length} hours`}>{hours.map((hour, i) => <Hour key={hour.time ?? `${hour.hour}-${i}`} hour={hour} />)}</ol>
        )}
        <p className="cc-caption">{weather.location ?? 'Central Park, NYC'} · <a href="https://open-meteo.com/" target="_blank" rel="noopener noreferrer">Open-Meteo</a>{updated && ` · Updated ${updated}`}</p>
      </div>
    </details>
  );
}

// The weather in a chip, for a collapsed sheet. With rain to warn of, the icon alone says the sky.
export function WeatherChip({ weather, onOpen }) {
  if (weather?.temp_f == null) return null;
  const wet = precipBadge(weather);
  return (
    <button type="button" className="bk-weather-chip" onClick={onOpen}>
      <span className="sr-only">New York weather: </span>
      <SkyIcon hour={weather} size={17} />
      <span className="bk-weather-chip__now"><b>{weather.temp_f}°F</b><span className={wet ? 'sr-only' : undefined}> · {weather.summary}</span></span>
      {wet && <span className="bk-weather__cue is-wet">{wet}</span>}
      <span className="sr-only">. Open the forecast</span>
    </button>
  );
}

// The API's note cut to its first clause, for a station card.
function shortNote(note) {
  const lead = note.split(':')[0].trim();
  return /slower/i.test(note) ? `${lead} · slower refills` : lead;
}

// Riding weather, and Citi Bike's own alerts. Without a full forecast, the API's note on why
// this hour is unlike an average one.
export default function Conditions({ conditions, compact = false, startOpen = false }) {
  if (!conditions) return null;
  const { note, alerts = [], weather } = conditions;
  const riding = weather?.temp_f != null;
  if (!riding && !note && !alerts.length) return null;
  return (
    <div className="bk-conditions">
      {riding ? <RidingWeather conditions={conditions} compact={compact} startOpen={startOpen} />
        : note && <p role="status"><CalendarDays size={18} aria-hidden="true" /><span>{compact ? shortNote(note) : note}</span></p>}
      {alerts.map((alert) => (
        <p key={alert.summary} className="is-alert" role="status"><TriangleAlert size={18} aria-hidden="true" /><span>{alert.summary}</span></p>
      ))}
    </div>
  );
}
