import React from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

const tick = { fill: 'var(--muted-foreground)', fontSize: 12 };

export default function BarChartView({ title, data, valueLabel = 'Value', unit }) {
  const formatValue = value => String(value) + (unit ? ` ${unit}` : '');

  return <figure className="cozy-spec__chart">
    <figcaption className={title ? 'cozy-spec__heading' : 'cozy-spec__sr-only'}>{title || 'Bar chart'}</figcaption>
    <div aria-hidden="true">
      <ResponsiveContainer width="100%" height={220} minWidth={0}>
        <BarChart data={data} accessibilityLayer={false}>
          <CartesianGrid stroke="var(--border)" vertical={false} />
          <XAxis dataKey="label" tick={tick} stroke="var(--border)" />
          <YAxis tick={tick} stroke="var(--border)" tickFormatter={formatValue} />
          <Tooltip formatter={formatValue} contentStyle={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--foreground)' }}
            itemStyle={{ color: 'var(--foreground)' }} />
          <Bar dataKey="value" name={valueLabel} fill="var(--chart-1)" isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
    <ul className="cozy-spec__sr-only" aria-label={valueLabel}>
      {data.map(({ label, value }, index) => <li key={index}>{label} — {formatValue(value)}</li>)}
    </ul>
  </figure>;
}
