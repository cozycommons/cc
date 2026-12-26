import React from 'react';

function buildStraightPath(points, xScale, yScale) {
  if (points.length < 2) return '';
  return points
    .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${xScale(i).toFixed(1)} ${yScale(pt).toFixed(1)}`)
    .join(' ');
}

function sampleMarkIndices(count) {
  if (count <= 10) return Array.from({ length: count }, (_, i) => i);
  const step = Math.max(1, Math.floor((count - 1) / 8));
  const indices = new Set();
  for (let i = 0; i < count; i += step) indices.add(i);
  indices.add(count - 1);
  return [...indices];
}

function MiniSeriesChart({ title, unit, series, domainMin, domainMax, threshold, cursorIndex }) {
  const width = 320;
  const height = 114;
  const padL = 34;
  const padR = 10;
  const padT = 10;
  const padB = 18;
  const count = Math.max(...series.map((s) => s.values.length), 0);

  if (count < 1) {
    return (
      <div className="sh-chart-card">
        <div className="sh-chart-head">
          <span>{title}</span>
          <span className="sh-muted">No history</span>
        </div>
      </div>
    );
  }

  const allVals = series.flatMap((s) => s.values);
  const lo = domainMin ?? Math.min(...allVals);
  const hi = domainMax ?? Math.max(...allVals);
  const span = Math.max(hi - lo, 1);
  const xScale = (i) => {
    if (count === 1) return padL + (width - padL - padR) / 2;
    return padL + (i / (count - 1)) * (width - padL - padR);
  };
  const yScale = (v) => padT + (1 - (v - lo) / span) * (height - padT - padB);
  const clampedCursor = typeof cursorIndex === 'number' && count > 0
    ? Math.max(0, Math.min(count - 1, cursorIndex))
    : count - 1;
  const markIndices = sampleMarkIndices(count);

  return (
    <div className="sh-chart-card">
      <div className="sh-chart-head">
        <span>{title}</span>
        <span className="sh-chart-legend commons-tabular">
          {series.map((s) => {
            const val = s.values[Math.min(clampedCursor, s.values.length - 1)];
            return (
              <span key={s.label} className="sh-legend-item">
                <i style={{ background: s.color }} />
                <span>{s.label}</span>
                <strong>{val != null ? `${val}${unit}` : '—'}</strong>
              </span>
            );
          })}
        </span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} className="sh-chart-svg" role="img" aria-label={title}>
        <line x1={padL} x2={width - padR} y1={padT} y2={padT} className="sh-chart-rule" />
        <line x1={padL} x2={width - padR} y1={height - padB} y2={height - padB} className="sh-chart-rule" />
        <text x={padL - 5} y={padT + 4} textAnchor="end" className="sh-axis-label">{Math.round(hi)}</text>
        <text x={padL - 5} y={height - padB + 3} textAnchor="end" className="sh-axis-label">{Math.round(lo)}</text>

        {threshold != null && threshold >= lo && threshold <= hi && (
          <line
            x1={padL}
            x2={width - padR}
            y1={yScale(threshold)}
            y2={yScale(threshold)}
            className="sh-threshold-line"
          />
        )}

        {count > 1 && (
          <line
            x1={xScale(clampedCursor)}
            x2={xScale(clampedCursor)}
            y1={padT}
            y2={height - padB}
            className="sh-cursor-line"
          />
        )}

        {series.map((s) => (
          <g key={s.label}>
            {s.values.length >= 2 && (
              <path
                d={buildStraightPath(s.values, xScale, yScale)}
                fill="none"
                stroke={s.color}
                strokeWidth={1.75}
                strokeLinejoin="miter"
                strokeLinecap="square"
              />
            )}
            {markIndices.map((idx) => {
              const v = s.values[idx];
              if (typeof v !== 'number') return null;
              const isCursor = idx === clampedCursor;
              const size = isCursor ? 5 : 3.5;
              return (
                <rect
                  key={`${s.label}-${idx}`}
                  x={xScale(idx) - size / 2}
                  y={yScale(v) - size / 2}
                  width={size}
                  height={size}
                  fill={s.color}
                />
              );
            })}
            {typeof s.values[clampedCursor] === 'number' && !markIndices.includes(clampedCursor) && (
              <rect
                x={xScale(clampedCursor) - 2.5}
                y={yScale(s.values[clampedCursor]) - 2.5}
                width={5}
                height={5}
                fill={s.color}
              />
            )}
          </g>
        ))}
      </svg>
    </div>
  );
}

export default function TelemetryCharts({ history, cursorIndex }) {
  const rows = Array.isArray(history) ? history : [];
  return (
    <div className="sh-charts-grid">
      <MiniSeriesChart
        title="Temperature"
        unit="°F"
        domainMin={20}
        domainMax={85}
        cursorIndex={cursorIndex}
        series={[
          { label: 'Living', color: 'var(--chart-2)', values: rows.map((r) => r.living_room_temp_f).filter((v) => typeof v === 'number') },
          { label: 'Bed', color: 'var(--chart-4)', values: rows.map((r) => r.bedroom_temp_f).filter((v) => typeof v === 'number') },
          { label: 'Out', color: 'var(--chart-3)', values: rows.map((r) => r.outdoor_temp_f).filter((v) => typeof v === 'number') },
        ]}
      />
      <MiniSeriesChart
        title="CO2"
        unit=" ppm"
        domainMin={400}
        domainMax={1800}
        threshold={1200}
        cursorIndex={cursorIndex}
        series={[
          { label: 'CO2', color: 'var(--chart-1)', values: rows.map((r) => r.co2_ppm).filter((v) => typeof v === 'number') },
        ]}
      />
      <MiniSeriesChart
        title="Humidity & PM2.5"
        unit=""
        domainMin={0}
        domainMax={100}
        threshold={35}
        cursorIndex={cursorIndex}
        series={[
          { label: 'RH%', color: 'var(--chart-4)', values: rows.map((r) => r.humidity_pct).filter((v) => typeof v === 'number') },
          { label: 'PM2.5', color: 'var(--chart-5)', values: rows.map((r) => r.pm25_ugm3).filter((v) => typeof v === 'number') },
        ]}
      />
    </div>
  );
}
