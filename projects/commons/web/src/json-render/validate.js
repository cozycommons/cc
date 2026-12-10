import { LIMITS } from './limits.js';
import { components } from './schema.js';

const encoder = new TextEncoder();
const reservedKeys = new Set(['__proto__', 'constructor', 'prototype']);
const isRecord = value => value !== null && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const isId = value => typeof value === 'string' && value.length > 0;
class InvalidSpec extends Error {}
const fail = message => { throw new InvalidSpec(message); };

const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const MAX_SAFE_INTEGER_BIGINT = BigInt(MAX_SAFE_INTEGER);

function checkRawJson(json) {
  let quoted = false;
  let depth = 0;
  for (let index = 0; index < json.length; index += 1) {
    const char = json[index];
    if (quoted && char === '\\') {
      index += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted) {
      if (char === '{' || char === '[') {
        depth += 1;
        if (depth > LIMITS.maxDepth) fail('JSON nesting exceeds the depth limit.');
      } else if (char === '}' || char === ']') {
        depth -= 1;
      } else if (char === '-' || (char >= '0' && char <= '9')) {
        const start = index;
        while (index + 1 < json.length && /[0-9.eE+-]/.test(json[index + 1])) index += 1;
        const token = json.slice(start, index + 1);
        if (/^-?\d+$/.test(token)) {
          const integer = BigInt(token);
          if (integer < -MAX_SAFE_INTEGER_BIGINT || integer > MAX_SAFE_INTEGER_BIGINT) {
            fail('Numeric value exceeds safe integer range.');
          }
        }
      }
    }
  }
}

function snapshotJson(value, depth, budget) {
  function spend(size) {
    budget.bytes -= size;
    if (budget.bytes < 0) fail('Spec exceeds the byte limit.');
  }

  function spendString(string) {
    spend(string.length);
    if (/[\uD800-\uDFFF]/u.test(string)) fail('Expected a well-formed Unicode string.');
    spend(encoder.encode(JSON.stringify(string)).length - string.length);
  }

  if (typeof value === 'string') {
    spendString(value);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) > MAX_SAFE_INTEGER) {
      fail('Numeric value exceeds safe integer range.');
    }
    spend(JSON.stringify(value).length);
    return value;
  }
  if (value === null || typeof value === 'boolean') {
    spend(JSON.stringify(value).length);
    return value;
  }
  if (depth > LIMITS.maxDepth) fail('JSON nesting exceeds the depth limit.');

  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) fail('Expected a plain array.');
    spend(2 + Math.max(0, value.length - 1));
    if (Reflect.ownKeys(value).length !== value.length + 1) fail('Expected a dense JSON array.');
    return Array.from({ length: value.length }, (_, index) =>
      snapshotJson(readOwn(value, index), depth + 1, budget));
  }
  if (!isRecord(value)) fail('Expected a plain JSON value.');
  const keys = Reflect.ownKeys(value);
  spend(2 + Math.max(0, keys.length - 1));
  return Object.fromEntries(keys.map(key => {
    if (typeof key !== 'string' || reservedKeys.has(key) || key.startsWith('$')) fail('Unexpected JSON key.');
    spendString(key);
    spend(1);
    return [key, snapshotJson(readOwn(value, key), depth + 1, budget)];
  }));
}

function readOwn(value, key) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) fail('Expected a JSON data property.');
  return descriptor.value;
}

function sanitize(value) {
  if (!isRecord(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, 'root')
    || !Object.hasOwn(value, 'elements') || !isId(value.root) || !isRecord(value.elements)) {
    fail('Expected root and elements.');
  }
  const entries = Object.entries(value.elements);
  if (!entries.length || entries.length > LIMITS.maxElements) fail('Invalid element count.');

  const elements = Object.fromEntries(entries.map(([id, element]) => {
    if (!isId(id) || !isRecord(element) || Object.keys(element).some(key => !['type', 'props', 'children'].includes(key))
      || !Object.hasOwn(element, 'type') || !Object.hasOwn(element, 'props')) fail('Invalid element fields.');
    const { type, props, children = [] } = element;
    if (typeof type !== 'string' || !Object.hasOwn(components, type)) fail('Unknown component.');
    if (!Array.isArray(children) || children.length > LIMITS.maxElements || !children.every(isId)
      || (children.length && !components[type].slots.length)) fail('Invalid children.');

    const parsed = components[type].props.safeParse(props);
    if (!parsed.success) fail('Invalid component props.');
    if (type === 'Tabs') {
      const tabs = new Set(parsed.data.tabs.map(tab => tab.id));
      if (tabs.size !== children.length || tabs.size !== parsed.data.tabs.length
        || (parsed.data.defaultTab !== undefined && !tabs.has(parsed.data.defaultTab))) fail('Invalid tab mapping.');
    }
    if (type === 'Table' && new Set(parsed.data.columns.map(column => column.key)).size !== parsed.data.columns.length) {
      fail('Duplicate table column.');
    }
    return [id, { type, props: parsed.data, children }];
  }));

  const visited = new Set();
  function visit(id, depth) {
    if (!Object.hasOwn(elements, id)) fail('Missing element.');
    if (visited.has(id)) fail('An element is referenced more than once.');
    if (depth > LIMITS.maxDepth) fail('Rendered tree exceeds the depth limit.');
    visited.add(id);
    for (const child of elements[id].children) visit(child, depth + 1);
  }
  visit(value.root, 1);
  if (visited.size !== entries.length) fail('Unreachable element.');
  return { root: value.root, elements };
}

export function validateSpec(raw) {
  try {
    let value = raw;
    if (typeof raw === 'string') {
      if (raw.length > LIMITS.maxBytes || encoder.encode(raw).length > LIMITS.maxBytes) {
        fail('Spec exceeds the byte limit.');
      }
      checkRawJson(raw);
      value = JSON.parse(raw);
    }
    const clean = snapshotJson(value, 1, { bytes: LIMITS.maxBytes });
    return { ok: true, spec: sanitize(clean) };
  } catch (error) {
    return { ok: false, error: error instanceof InvalidSpec ? error.message : 'Invalid JSON.' };
  }
}
