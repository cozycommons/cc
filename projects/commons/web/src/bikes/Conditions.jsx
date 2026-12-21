import React from 'react';
import { CalendarDays, CloudDrizzle, CloudRain, Snowflake, ThermometerSnowflake, TriangleAlert } from 'lucide-react';

const ICONS = { drizzle: CloudDrizzle, rain: CloudRain, 'heavy rain': CloudRain, snow: Snowflake };

// Short first-clause label for compact single-line weather pills (e.g. "Freezing, -1°C · slower refills").
function shortNote(note) {
  const lead = note.split(':')[0]?.trim() || note;
  return /slower/i.test(note) ? `${lead} · slower refills` : lead;
}

// Why this hour is unlike an average one (weather, holiday), and Citi Bike's own alerts.
// Shown only when there is something to say; the API words the note.
export default function Conditions({ conditions, compact = false }) {
  if (!conditions) return null;
  const { note, alerts = [], weather } = conditions;
  if (!note && !alerts.length) return null;
  const Icon = (weather && ICONS[weather.sky])
    || (weather && (weather.snow_72h_cm >= 2 ? Snowflake : weather.temp_c < 0 ? ThermometerSnowflake : null))
    || CalendarDays;
  return (
    <div className="bk-conditions" role="status">
      {note && (compact ? (
        <details className="bk-conditions__compact">
          <summary><Icon size={15} aria-hidden="true" /><span>{shortNote(note)}</span></summary>
          <p className="bk-conditions__detail">{note}</p>
        </details>
      ) : (
        <p><Icon size={18} aria-hidden="true" /><span>{note}</span></p>
      ))}
      {alerts.map((alert) => (
        <p key={alert.summary} className="is-alert"><TriangleAlert size={18} aria-hidden="true" /><span>{alert.summary}</span></p>
      ))}
    </div>
  );
}
