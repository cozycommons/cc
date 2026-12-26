import React, { useEffect, useRef, useState } from 'react';

const HEIGHT = 150, TOP = 8, BOTTOM = 24, LEFT = 34;
const short = (day) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

function niceTop(max) {
  const step = 10 ** Math.floor(Math.log10(Math.max(1, max)));
  return Math.max(2, [1, 2, 5, 10].map((n) => n * step).find((n) => n >= max));
}

export default function DailyBars({ rows }) {
  const box = useRef(null);
  const [width, setWidth] = useState(320);
  const [picked, setPicked] = useState(null);
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(200, Math.round(entry.contentRect.width))));
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);
  if (rows.length === 0) return null;
  const top = niceTop(Math.max(...rows.map((row) => row.visits)));
  const slot = (width - LEFT) / rows.length;
  const y = (value) => TOP + (1 - value / top) * (HEIGHT - TOP - BOTTOM);
  const shown = rows[picked] ? picked : rows.length - 1;
  const labels = [...new Set([0, Math.floor((rows.length - 1) / 2), rows.length - 1])];
  const pick = (event) => {
    const x = event.clientX - box.current.getBoundingClientRect().left - LEFT;
    setPicked(Math.min(rows.length - 1, Math.max(0, Math.floor(x / slot))));
  };
  return <div className="admin-bars">
    <p className="admin-muted">{shown === rows.length - 1 ? 'Today' : short(rows[shown].day)}: <strong>{rows[shown].visits.toLocaleString()}</strong></p>
    <div ref={box} className="admin-bars-plot" style={{ height: HEIGHT }} onClick={pick} onPointerMove={(event) => { if (event.pointerType === 'mouse') pick(event); }} onPointerLeave={() => setPicked(null)}>
      <svg width={width} height={HEIGHT} aria-hidden="true">
        {[0, top / 2, top].map((value) => <g key={value}>
          <line x1={LEFT} x2={width} y1={y(value)} y2={y(value)} stroke="var(--border)" />
          <text x={LEFT - 6} y={y(value) + 4} textAnchor="end">{value.toLocaleString()}</text>
        </g>)}
        {rows.map((row, index) => {
          const bar = Math.min(24, Math.max(1.5, slot - 2)), tall = y(0) - y(row.visits), round = Math.min(4, bar / 2, tall);
          const x = LEFT + index * slot + (slot - bar) / 2;
          return row.visits > 0 && <path key={row.day} opacity={index === shown || picked === null ? 1 : .45} fill="var(--chart-1)"
            d={`M${x} ${y(0)}v${round - tall}q0 ${-round} ${round} ${-round}h${bar - 2 * round}q${round} 0 ${round} ${round}v${tall - round}z`} />;
        })}
        {labels.map((index) => <text key={index} y={HEIGHT - 6} textAnchor={index === 0 ? 'start' : index === rows.length - 1 ? 'end' : 'middle'}
          x={index === 0 ? LEFT : index === rows.length - 1 ? width : LEFT + (index + .5) * slot}>{short(rows[index].day)}</text>)}
      </svg>
    </div>
    <table className="sr-only"><caption>Visits each day</caption><tbody>
      {rows.map((row) => <tr key={row.day}><th scope="row">{row.day}</th><td>{row.visits}</td></tr>)}
    </tbody></table>
  </div>;
}
