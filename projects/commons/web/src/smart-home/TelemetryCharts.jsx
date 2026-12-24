import React from 'react';

function buildPath(points, xScale, yScale) {
  if (!points.length) return '';
  return points
    .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${xScale(i).toFixed(1)} ${yScale(pt).toFixed(1)}`)
    .join(' ');
}

function MiniSeriesChart({ title, unit, series, domainMin, domainMax, threshold }) {
  const width = 320;
  const height = 110;
  const padL = 34;
  const padR = 10;
  const padT = 10;
  const padB = 18;
  const count = Math.max(...series.map((s) => s.values.length), 0);

  if (count < 2) {
    return (
      <div className="home-chart-card">
        <div className="home-chart-head">
          <span>{title}</span>
          <span className="home-muted">No history</span>
        </div>
      </div>
    );
  }

  const allVals = series.flatMap((s) => s.values);
  const lo = domainMin ?? Math.min(...allVals);
  const hi = domainMax ?? Math.max(...allVals);
  const span = Math.max(hi - lo, 1);
  const xScale = (i) => padL + (i / Math.max(count - 1, 1)) * (width - padL - padR);
  const yScale = (v) => padT + (1 - (v - lo) / span) * (height - padT - padB);

  return (
    <div className="home-chart-card">
      <div className="home-chart-head">
        <span>{title}</span>
        <span className="home-chart-legend">
          {series.map((s) => (
            <span key={s.label} className="home-legend-item">
              <i style={{ background: s.color }} />
              {s.label}: {s.values[s.values.length - 1]}{unit}
            </span>
          ))}
        </span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} className="home-chart-svg" role="img" aria-label={title}>
        <text x={padL - 4} y={padT + 6} textAnchor="end" className="home-axis-label">{Math.round(hi)}</text>
        <text x={padL - 4} y={height - padB} textAnchor="end" className="home-axis-label">{Math.round(lo)}</text>
        {threshold != null && threshold >= lo && threshold <= hi && (
          <line
            x1={padL}
            x2={width - padR}
            y1={yScale(threshold)}
            y2={yScale(threshold)}
            className="home-threshold-line"
          />
        )}
        {series.map((s) => (
          <path
            key={s.label}
            d={buildPath(s.values, xScale, yScale)}
            fill="none"
            stroke={s.color}
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
      </svg>
    </div>
  );
}

export default function TelemetryCharts({ history }) {
  const rows = Array.isArray(history) ? history : [];
  return (
    <div className="home-charts-grid">
      <MiniSeriesChart
        title="Temperature"
        unit="°F"
        domainMin={20}
        domainMax={85}
        series={[
          { label: 'Living', color: '#d45d2a', values: rows.map((r) => r.living_room_temp_f).filter((v) => typeof v === 'number') },
          { label: 'Bed', color: '#2b7bb9', values: rows.map((r) => r.bedroom_temp_f).filter((v) => typeof v === 'number') },
          { label: 'Out', color: '#8f867b', values: rows.map((r) => r.outdoor_temp_f).filter((v) => typeof v === 'number') },
        ]}
      />
      <MiniSeriesChart
        title="CO2"
        unit=" ppm"
        domainMin={400}
        domainMax={1800}
        threshold={1200}
        series={[
          { label: 'CO2', color: '#3a7d7c', values: rows.map((r) => r.co2_ppm).filter((v) => typeof v === 'number') },
        ]}
      />
      <MiniSeriesChart
        title="Humidity & PM2.5"
        unit=""
        domainMin={0}
        domainMax={100}
        threshold={35}
        series={[
          { label: 'RH%', color: '#4a6fa5', values: rows.map((r) => r.humidity_pct).filter((v) => typeof v === 'number') },
          { label: 'PM2.5', color: '#c4832b', values: rows.map((r) => r.pm25_ugm3).filter((v) => typeof v === 'number') },
        ]}
      />
    </div>
  );
}
