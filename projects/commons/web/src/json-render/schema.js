import { z } from 'zod';
import { LIMITS } from './limits.js';

const string = max => z.string().max(max);
const id = max => string(max).min(1);
const safeNumber = z.number().finite().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const cell = z.union([string(1000), safeNumber, z.boolean(), z.null()]);
const column = z.object({
  key: id(40),
  label: string(80),
  align: z.enum(['left', 'right']).optional(),
}).strict();
const tab = z.object({ id: id(40), label: string(60) }).strict();
const point = z.object({ label: string(60), value: safeNumber }).strict();

function component(shape, description, slots = []) {
  return { props: z.object(shape).strict(), description, slots };
}

export const components = {
  Card: component({
    title: string(120).optional(),
    description: string(300).optional(),
  }, 'Group related content in a card.', ['default']),
  Stack: component({
    direction: z.enum(['vertical', 'horizontal']).optional(),
    gap: z.enum(['sm', 'md', 'lg']).optional(),
    wrap: z.boolean().optional(),
  }, 'Arrange related content.', ['default']),
  Metric: component({
    label: string(80),
    value: string(80),
    detail: string(160).optional(),
    tone: z.enum(['neutral', 'positive', 'warning', 'danger']).optional(),
  }, 'Highlight a value with its label.'),
  Callout: component({
    title: string(120).optional(),
    text: string(600),
    tone: z.enum(['neutral', 'info', 'positive', 'warning']).optional(),
  }, 'Highlight a short note.'),
  Text: component({
    content: string(1000),
    variant: z.enum(['body', 'muted', 'heading', 'mono']).optional(),
  }, 'Display plain text.'),
  Badge: component({
    label: string(60),
    variant: z.enum(['default', 'secondary', 'outline']).optional(),
  }, 'Display a short status label.'),
  Divider: component({}, 'Separate adjacent content.'),
  Table: component({
    caption: string(120).optional(),
    columns: z.array(column).min(1).max(LIMITS.maxTableColumns),
    rows: z.array(z.record(id(40), cell)).max(LIMITS.maxTableRows),
    filterable: z.boolean().optional(),
  }, 'Display rows of data with an optional local text filter.'),
  Tabs: component({
    tabs: z.array(tab).min(1).max(8),
    defaultTab: id(40).optional(),
  }, 'Pair tabs with children in the same order. Use unique tab IDs.', ['default']),
  BarChart: component({
    title: string(120).optional(),
    data: z.array(point).min(1).max(LIMITS.maxChartPoints),
    valueLabel: string(60).optional(),
    unit: string(16).optional(),
  }, 'Compare numeric values across categories.'),
};
