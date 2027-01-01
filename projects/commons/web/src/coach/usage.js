export const USAGE_KEY = 'tape-usage-v1';
export const USAGE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const USAGE_MAX_EVENTS = 5000;
const LABEL_MAX = 48;
const CLICKABLE = 'button, summary, [role="tab"], [role="button"], [data-usage]';

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readUsage(now = Date.now()) {
  const store = storage();
  if (!store) return [];
  let events;
  try {
    events = JSON.parse(store.getItem(USAGE_KEY) || '[]');
  } catch {
    return [];
  }
  return Array.isArray(events) ? events.filter((e) => e && now - e.t < USAGE_TTL_MS) : [];
}

function writeUsage(events) {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(USAGE_KEY, JSON.stringify(events.slice(-USAGE_MAX_EVENTS)));
  } catch {
    store.removeItem(USAGE_KEY);
  }
}

export function recordUsage(kind, label, where = '', now = Date.now()) {
  if (!label) return;
  writeUsage([...readUsage(now), { t: now, kind, label, where }]);
}

export function clearUsage() {
  storage()?.removeItem(USAGE_KEY);
}

export function usageLabel(el) {
  const raw = el.getAttribute('data-usage') || el.getAttribute('aria-label') || el.textContent || el.getAttribute('title') || '';
  return raw.replace(/\s+/g, ' ').replace(/\d+/g, '#').trim().slice(0, LABEL_MAX);
}

export function usageWhere(search) {
  const qs = new URLSearchParams(search);
  if (qs.get('study') || qs.get('replay')) return `viewer:${qs.get('mode') || 'round'}`;
  if (qs.get('map')) return 'viewer:lab';
  return `tab:${qs.get('tab') || 'matches'}`;
}

export function installUsageCapture(doc = document) {
  const onClick = (event) => {
    const el = event.target instanceof Element ? event.target.closest(CLICKABLE) : null;
    if (!el || el.closest('[data-usage-skip]')) return;
    recordUsage('click', usageLabel(el), usageWhere(doc.location?.search || ''));
  };
  doc.addEventListener('click', onClick, true);
  return () => doc.removeEventListener('click', onClick, true);
}

export function summarizeUsage(events) {
  const rows = new Map();
  for (const e of events) {
    const key = `${e.kind}|${e.where}|${e.label}`;
    const row = rows.get(key) || { kind: e.kind, where: e.where, label: e.label, count: 0, last: 0 };
    row.count += 1;
    row.last = Math.max(row.last, e.t);
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.count - a.count || b.last - a.last);
}

export function usageText(events, now = Date.now()) {
  const days = events.length ? Math.max(1, Math.ceil((now - Math.min(...events.map((e) => e.t))) / 86400000)) : 0;
  const lines = summarizeUsage(events).map((r) => `${r.count}\t${r.kind}\t${r.where}\t${r.label}`);
  return [`Tape usage on this device, last ${days} day(s), ${events.length} events`, 'count\tkind\twhere\tlabel', ...lines].join('\n');
}
