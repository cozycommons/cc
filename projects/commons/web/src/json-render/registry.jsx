import React, { createContext, lazy, Suspense, useContext, useId, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs';

import RenderBoundary from './RenderBoundary.jsx';

const BarChartView = lazy(() => import('./BarChartView.jsx'));
export const RenderFailureContext = createContext(null);

function CardView({ title, description, children }) {
  return <Card>
    {(title || description) && <CardHeader>
      {title && <CardTitle className="cozy-spec__heading">{title}</CardTitle>}
      {description && <CardDescription>{description}</CardDescription>}
    </CardHeader>}
    {React.Children.count(children) > 0 && <CardContent className="cozy-spec__stack">{children}</CardContent>}
  </Card>;
}

function StackView({ direction = 'vertical', gap = 'md', wrap = false, children }) {
  return <div className="cozy-spec__stack" data-direction={direction} data-gap={gap} data-wrap={wrap}>{children}</div>;
}

function MetricView({ label, value, detail, tone = 'neutral' }) {
  return <dl className="cozy-spec__metric" data-tone={tone}>
    <dt>{label}</dt>
    <dd className="cozy-spec__metric-value">{value}</dd>
    {detail && <dd className="cozy-spec__muted">{detail}</dd>}
  </dl>;
}

function CalloutView({ title, text, tone = 'neutral' }) {
  return <div className="cozy-spec__callout" data-tone={tone}>
    {title && <strong>{title}</strong>}
    <p>{text}</p>
  </div>;
}

function TextView({ content, variant = 'body' }) {
  if (variant === 'heading') return <h3 className="cozy-spec__heading">{content}</h3>;
  return <p className={variant === 'body' ? undefined : `cozy-spec__${variant}`}>{content}</p>;
}

function cellText(row, key) {
  return Object.hasOwn(row, key) ? String(row[key] ?? '') : '';
}

function TableView({ caption, columns, rows, filterable }) {
  const [query, setQuery] = useState('');
  const search = query.trim().toLowerCase();
  const visibleRows = rows.map((row, index) => ({ row, index })).filter(({ row }) =>
    !search || columns.some(({ key }) => cellText(row, key).toLowerCase().includes(search)));

  return <div className="cozy-spec__stack">
    {filterable && <label className="cozy-spec__filter">
      {caption ? `Filter ${caption}` : 'Filter rows'}
      <Input type="search" value={query} onValueChange={setQuery} />
    </label>}
    <div className="cozy-spec__table-scroll">
      <table className="cozy-spec__table">
        {caption && <caption>{caption}</caption>}
        <thead><tr>{columns.map(({ key, label, align }) =>
          <th key={key} scope="col" data-align={align}>{label}</th>)}</tr></thead>
        <tbody>
          {visibleRows.map(({ row, index }) => <tr key={index}>{columns.map(({ key, align }) =>
            <td key={key} data-align={align}>{cellText(row, key)}</td>)}</tr>)}
          {!visibleRows.length && <tr><td colSpan={columns.length}>{search ? 'No matching rows.' : 'No rows.'}</td></tr>}
        </tbody>
      </table>
    </div>
  </div>;
}

function TabsView({ tabs, defaultTab = tabs[0].id, children }) {
  const prefix = useId();
  const panels = React.Children.toArray(children);
  const tabValue = id => `${prefix}-${id}`;
  return <Tabs defaultValue={tabValue(defaultTab)}>
    <TabsList aria-label="Views" className="flex-wrap gap-y-0">
      {tabs.map(({ id, label }) => <TabsTab key={id} value={tabValue(id)} className="max-w-full whitespace-normal">{label}</TabsTab>)}
    </TabsList>
    {tabs.map(({ id }, index) => <TabsPanel key={id} value={tabValue(id)}>{panels[index]}</TabsPanel>)}
  </Tabs>;
}

const views = {
  Card: CardView,
  Stack: StackView,
  Metric: MetricView,
  Callout: CalloutView,
  Text: TextView,
  Badge: ({ label, variant }) => <Badge variant={variant} className="whitespace-normal">{label}</Badge>,
  Divider: () => <hr className="cozy-spec__divider" />,
  Table: TableView,
  Tabs: TabsView,
  BarChart: props => <Suspense fallback={<p role="status">Loading chart…</p>}><BarChartView {...props} /></Suspense>,
};

export const registry = Object.fromEntries(Object.entries(views).map(([name, View]) => {
  function RegisteredView({ element, children }) {
    const onFailure = useContext(RenderFailureContext);
    return <RenderBoundary onFailure={onFailure}><View {...element.props}>{children}</View></RenderBoundary>;
  }
  return [name, RegisteredView];
}));
