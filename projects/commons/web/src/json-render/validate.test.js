// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { cozyCatalog, LIMITS } from './catalog.js';
import { validateSpec } from './validate.js';
import fixtures from './fixtures.json';

const element = (type, props = {}, children) => ({ type, props, ...(children && { children }) });
const spec = (node, others = {}) => ({ root: 'root', elements: { root: node, ...others } });
const divider = element('Divider');
const table = rows => element('Table', { columns: [{ key: 'name', label: 'Name' }], rows });
const tabs = (items, children, defaultTab) => element('Tabs', {
  tabs: items.map(id => ({ id, label: id })), ...(defaultTab && { defaultTab }),
}, children);
const chain = length => ({
  root: '0',
  elements: Object.fromEntries(Array.from({ length }, (_, i) =>
    [String(i), i === length - 1 ? divider : element('Stack', {}, [String(i + 1)])])),
});

describe('Commons spec validation', () => {
  it.each(fixtures)('shares the MCP contract for $name', ({ spec: input, valid }) => {
    expect(validateSpec(input).ok).toBe(valid);
  });

  it.each([
    element('Card', { title: 'Overview', description: 'Today' }, ['child']),
    element('Stack', { direction: 'horizontal', gap: 'sm', wrap: true }, ['child']),
    element('Metric', { label: 'Progress', value: '12', detail: 'Today', tone: 'positive' }),
    element('Callout', { title: 'Notice', text: 'Read this', tone: 'info' }),
    element('Text', { content: '<b>Plain text</b>', variant: 'mono' }),
    element('Badge', { label: 'Ready', variant: 'outline' }),
    divider,
    table([{ name: 'Jo', count: 7, present: true, end: null }]),
    tabs(['details'], ['child'], 'details'),
    element('BarChart', { data: [{ label: 'Today', value: 12 }], unit: 'kg' }),
  ].map(node => [node.type, node]))('accepts and copies %s', (_type, node) => {
    const input = spec(node, node.children ? { child: divider } : {});
    const result = validateSpec(input);
    expect(result.ok).toBe(true);
    expect(result.spec).not.toBe(input);
    expect(result.spec.elements.root.props).not.toBe(node.props);
    expect(validateSpec(JSON.stringify(input))).toEqual(result);
  });

  it('exports a catalog with ten presentation components and zero actions', () => {
    expect(cozyCatalog.componentNames).toHaveLength(10);
    expect(cozyCatalog.actionNames).toEqual([]);
    expect(cozyCatalog.schema.builtInActions).toEqual([]);
  });

  it('accepts both limits exactly', () => {
    const json = JSON.stringify(spec(divider));
    expect(validateSpec(json.padEnd(LIMITS.maxBytes)).ok).toBe(true);
    expect(validateSpec(chain(LIMITS.maxDepth)).ok).toBe(true);
    const leaves = Array.from({ length: LIMITS.maxElements - 1 }, (_, index) => [String(index), divider]);
    expect(validateSpec(spec(element('Stack', {}, leaves.map(([id]) => id)), Object.fromEntries(leaves))).ok).toBe(true);
  });

  it.each([
    ['invalid JSON', '{'],
    ['oversized UTF-8 input', `"${'é'.repeat(8192)}"`],
    ['oversized parsed input', spec(table(Array.from({ length: 60 }, () => ({ name: 'é'.repeat(200) }))))],
    ['too many elements', spec(divider, Object.fromEntries(Array.from({ length: 128 }, (_, i) => [i, divider])))],
    ['overdeep tree', chain(LIMITS.maxDepth + 1)],
    ['overdeep JSON', '['.repeat(13) + '0' + ']'.repeat(13)],
    ['overdeep duplicate field', '{"root":' + '['.repeat(13) + '0' + ']'.repeat(13) + ',"root":"root","elements":{"root":{"type":"Divider","props":{}}}}'],
    ['cycle', spec(element('Stack', {}, ['child']), { child: element('Card', {}, ['root']) })],
    ['duplicate child', spec(element('Stack', {}, ['child', 'child']), { child: divider })],
    ['shared child', spec(element('Stack', {}, ['a', 'b']), {
      a: element('Card', {}, ['leaf']), b: element('Card', {}, ['leaf']), leaf: divider,
    })],
    ['orphan', spec(divider, { child: divider })],
    ['missing root', { ...spec(divider), root: 'toString' }],
    ['missing child', spec(element('Stack', {}, ['missing']))],
    ['leaf with child', spec(element('Divider', {}, ['child']), { child: divider })],
    ['unknown component', spec(element('Link'))],
    ['unknown prop', spec(element('Text', { content: 'Hello', className: 'anything' }))],
    ['reserved key', '{"root":"root","elements":{"root":{"type":"Divider","props":{"__proto__":{}}}}}'],
    ['nested prototype key', spec(table([{ constructor: 'blocked' }]))],
    ['state expression', spec(element('Text', { content: { $state: '/name' } }))],
    ['nested expression key', spec(table([{ $computed: 'anything' }]))],
    ['top-level state', { ...spec(divider), state: {} }],
    ['top-level actions', { ...spec(divider), actions: {} }],
    ['element action', spec({ ...divider, on: { press: { action: 'setState' } } })],
    ['visibility', spec({ ...divider, visible: true })],
    ['repeat', spec({ ...divider, repeat: {} })],
    ['named slots', spec({ ...divider, slots: {} })],
    ['mismatched tab counts', spec(tabs(['a', 'b'], ['child']), { child: divider })],
    ['duplicate tab IDs', spec(tabs(['a', 'a'], ['a', 'b']), { a: divider, b: divider })],
    ['unknown default tab', spec(tabs(['a'], ['child'], 'b'), { child: divider })],
    ['too many table rows', spec(table(Array.from({ length: 101 }, () => ({}))))],
    ['cell with non-JSON object', spec(table([{ name: new Date() }]))],
    ['overflowed chart number', '{"root":"root","elements":{"root":{"type":"BarChart","props":{"data":[{"label":"A","value":1e999}]}}}}'],
    ['overlong text', spec(element('Text', { content: 'a'.repeat(1001) }))],
  ])('rejects %s', (_name, input) => {
    expect(validateSpec(input)).toEqual({ ok: false, error: expect.any(String) });
  });

  it('rejects accessors without calling them', () => {
    let reads = 0;
    const input = { ...spec(divider), get extra() { reads += 1; return 0; } };
    expect(validateSpec(input).ok).toBe(false);
    expect(reads).toBe(0);
  });

  it('applies the normalized byte budget equally to string and parsed inputs', () => {
    const keys = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const row = `{${keys.map(k => `"${k}":1e15`).join(',')}}`;
    const columns = keys.map(key => ({ key, label: key }));
    const raw = `{"root":"r","elements":{"r":{"type":"Table","props":{"columns":${JSON.stringify(columns)},"rows":[${Array(100).fill(row).join(',')}]}}}}`;
    expect(raw.length).toBeLessThan(LIMITS.maxBytes);
    expect(validateSpec(raw).ok).toBe(false);
    expect(validateSpec(JSON.parse(raw)).ok).toBe(false);
  });

  it('enforces safe integer precision bounds on both string and parsed specs', () => {
    const safeRaw = '{"root":"r","elements":{"r":{"type":"Table","props":{"columns":[{"key":"id","label":"ID"}],"rows":[{"id":9007199254740991}]}}}}';
    const safeResult = validateSpec(safeRaw);
    expect(safeResult.ok).toBe(true);
    expect(safeResult.spec.elements.r.props.rows[0].id).toBe(9007199254740991);

    const stringIdRaw = '{"root":"r","elements":{"r":{"type":"Table","props":{"columns":[{"key":"id","label":"ID"}],"rows":[{"id":"9007199254740993"}]}}}}';
    expect(validateSpec(stringIdRaw).ok).toBe(true);

    for (const unsafe of ['9007199254740992', '9007199254740993', '-9007199254740993', '1e20']) {
      const unsafeRaw = `{"root":"r","elements":{"r":{"type":"Table","props":{"columns":[{"key":"id","label":"ID"}],"rows":[{"id":${unsafe}}]}}}}`;
      expect(validateSpec(unsafeRaw).ok).toBe(false);
    }
    expect(validateSpec(spec(table([{ id: 9007199254740992 }]))).ok).toBe(false);
    expect(validateSpec(spec(table([{ id: 1e20 }]))).ok).toBe(false);
  });
});
