import React from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import CozyView from './CozyView.jsx';

const chartMock = vi.hoisted(() => ({ fail: false }));

vi.mock('recharts', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    ResponsiveContainer: ({ children, height = 220 }) => {
      if (chartMock.fail) throw new Error('Chart unavailable');
      return React.isValidElement(children)
        ? React.cloneElement(children, { width: 480, height })
        : null;
    },
  };
});

const text = content => ({ type: 'Text', props: { content } });
const divider = { type: 'Divider', props: {} };
const dashboard = {
  root: 'toString',
  elements: {
    toString: { type: 'Card', props: { title: 'Overview', description: 'Today' }, children: ['stack'] },
    stack: { type: 'Stack', props: {}, children: ['metric', 'callout', 'badge', 'divider', 'tabs'] },
    metric: { type: 'Metric', props: { label: 'Total', value: '12', detail: 'So far' } },
    callout: { type: 'Callout', props: { text: 'Read this' } },
    badge: { type: 'Badge', props: { label: 'Ready' } },
    divider,
    tabs: { type: 'Tabs', props: { tabs: [{ id: 'one', label: 'Summary' }, { id: 'two', label: 'Details' }] }, children: ['text', 'table'] },
    text: text('<b>Plain text</b>'),
    table: { type: 'Table', props: {
      caption: 'Members', columns: [{ key: 'name', label: 'Name' }, { key: 'active', label: 'Active' }],
      rows: [{ name: 'Jo', active: false }, { name: 'Alex', active: true }], filterable: true,
    } },
  },
};

it('renders presentation components and switches, filters and scopes state locally', async () => {
  const user = userEvent.setup();
  render(<><section aria-label="First"><CozyView spec={dashboard} /></section>
    <section aria-label="Second"><CozyView spec={dashboard} /></section></>);
  const first = within(screen.getByRole('region', { name: 'First' }));
  const second = within(screen.getByRole('region', { name: 'Second' }));
  for (const value of ['Overview', 'Today', 'Total', '12', 'So far', 'Read this', 'Ready', '<b>Plain text</b>']) {
    expect(first.getByText(value)).toBeVisible();
  }
  expect(first.getByRole('separator')).toBeVisible();
  expect(first.getByRole('tab', { name: 'Details' }).id).not.toBe(second.getByRole('tab', { name: 'Details' }).id);

  const firstSummary = first.getByRole('tab', { name: 'Summary' });
  firstSummary.focus();
  await user.keyboard('{ArrowRight}');
  expect(first.getByRole('tab', { name: 'Details', selected: true })).toHaveFocus();
  expect(second.getByRole('tab', { name: 'Summary', selected: true })).toBeVisible();
  const firstFilter = first.getByRole('searchbox', { name: 'Filter Members' });
  expect(first.getByRole('table', { name: 'Members' })).toBeVisible();
  expect(first.getByText('false')).toBeVisible();
  await user.type(firstFilter, 'ALEX');
  expect(first.queryByText('Jo')).not.toBeInTheDocument();
  expect(first.getByText('Alex')).toBeVisible();
  await user.click(second.getByRole('tab', { name: 'Details' }));
  expect(second.getByRole('searchbox', { name: 'Filter Members' })).toHaveValue('');
  expect(second.getByText('Jo')).toBeVisible();
  await user.type(firstFilter, 'zz');
  expect(first.getByText('No matching rows.')).toBeVisible();
});

it('uses the caller fallback for invalid specs and allows a subsequent valid render', () => {
  const fallback = <pre>Source</pre>;
  const { rerender } = render(<CozyView raw="{" fallback={fallback} />);
  expect(screen.getByText('Source')).toBeVisible();
  rerender(<CozyView spec={dashboard} fallback={fallback} />);
  expect(screen.getByText('Overview')).toBeVisible();
});

it('renders a real bar SVG with Cozy Wabi chart fill across light and dark themes', async () => {
  const chartSpec = { root: 'chart', elements: { chart: { type: 'BarChart', props: {
    title: 'Monthly totals', data: [{ label: 'May', value: 12 }, { label: 'Jun', value: 18 }], valueLabel: 'Weight', unit: 'kg',
  } } } };
  for (const theme of ['light', 'dark']) {
    const { container, unmount } = render(<div className="commons-theme" data-theme={theme}><CozyView spec={chartSpec} /></div>);
    expect(await screen.findByText('Monthly totals')).toBeVisible();
    expect(within(screen.getByRole('list', { name: 'Weight' })).getByText('May — 12 kg')).toBeInTheDocument();
    const bars = container.querySelectorAll('.recharts-bar-rectangle path, .recharts-rectangle');
    expect(bars.length).toBeGreaterThanOrEqual(2);
    for (const bar of bars) {
      expect(bar.getAttribute('fill')).toBe('var(--chart-1)');
    }
    unmount();
  }
});

it('falls back after a chart render failure and recovers after editing the spec', async () => {
  const chart = { root: 'chart', elements: { chart: { type: 'BarChart', props: { data: [{ label: 'May', value: 12 }] } } } };
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  chartMock.fail = true;
  try {
    const { rerender } = render(<CozyView spec={chart} fallback={<pre>Chart source</pre>} />);
    expect(await screen.findByText('Chart source')).toBeVisible();
    rerender(<CozyView spec={dashboard} />);
    expect(screen.getByText('Overview')).toBeVisible();
  } finally {
    chartMock.fail = false;
    errorLog.mockRestore();
  }
});
