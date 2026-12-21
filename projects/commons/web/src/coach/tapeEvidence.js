export function evidence(p) {
  if (!Number.isFinite(p)) return 'early call';
  return p < 0.05 ? 'solid' : p < 0.25 ? 'leaning' : 'early call';
}

export function pText(p) {
  if (!Number.isFinite(p)) return 'p = –';
  if (p < 0.001) return 'p < 0.001';
  const rounded = Number(p.toPrecision(3));
  return evidence(rounded) === evidence(p) ? 'p = ' + rounded : 'p < ' + rounded;
}

export function sample(p, n) {
  return pText(p) + ' · n = ' + (n ?? '–');
}

export function comparisonText(p, n) {
  return sample(p, n) + ' · ' + evidence(p);
}
