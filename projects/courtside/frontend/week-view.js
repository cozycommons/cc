// Every saved whole-matchup estimate, oldest first. Latest-per-day history
// fills the period before append-only captures existed.
export function estimateTimeline(data) {
  const captures = data.captures || [], first = captures.length ? Math.min(...captures.map(c => Date.parse(c.captured_at))) : Infinity
  const rows = [...(data.history || []).filter(h => Date.parse(h.captured_at) < first).map(h => ({captured_at: h.captured_at,
    scoring_date: h.date, chance: h.chance, version: h.version, projected_totals: h.projected_totals, low: null, high: null})), ...captures]
  const sorted = [...rows].filter(r => Number.isFinite(r.chance)).sort((a, b) => Date.parse(a.captured_at) - Date.parse(b.captured_at))
  const lastOfDay = new Map(sorted.map((row, index) => [row.scoring_date, index]))
  return sorted.map((row, index) => ({
    time: Date.parse(row.captured_at), date: row.scoring_date, chance: row.chance, version: row.version || null,
    band: Number.isFinite(row.low) && Number.isFinite(row.high) ? [row.low, row.high] : null,
    ours: row.projected_totals?.[0] ?? null, theirs: row.projected_totals?.[1] ?? null,
    dayClose: lastOfDay.get(row.scoring_date) === index,
  }))
}
