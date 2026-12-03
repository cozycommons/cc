// Shape check for /api/simulation; see docs/dashboard-contract.md.
const num = v => v === null || Number.isFinite(v)
const pairOf = (v, ok) => Array.isArray(v) && v.length === 2 && v.every(ok)
const REASONS = new Set(['bench', 'ir', 'out'])

export function contractErrors(data, {requireAdditions = true} = {}) {
  const errors = [], fail = (path, message) => errors.push(`${path}: ${message}`)
  if (!Array.isArray(data?.performance)) return ['performance: missing']
  data.performance.forEach((day, i) => {
    const at = `performance[${i}] ${day.date}`
    if (!pairOf(day.actual ?? [null, null], num)) fail(at, 'actual must be a pair of numbers or nulls')
    if (day.baseline != null && !pairOf(day.baseline, Number.isFinite)) fail(at, 'baseline must be a numeric pair or null')
    if (!requireAdditions && day.lineup === undefined) return
    if ((day.baseline == null) !== (day.baseline_captured_at == null)) fail(at, 'baseline_captured_at must accompany baseline')
    if (!pairOf(day.lab_coverage, c => pairOf(c, Number.isInteger) && c[0] <= c[1])) fail(at, 'lab_coverage must be [[frozen, total], [frozen, total]]')
    if (!pairOf(day.lineup, side => side && Number.isInteger(side.started) && Array.isArray(side.left_out))) {
      fail(at, 'lineup must be two {started, left_out} sides'); return
    }
    day.lineup.forEach((side, s) => {
      if (Array.isArray(day.games) && side.started !== day.games[s]) fail(at, `lineup[${s}].started must equal games[${s}]`)
      side.left_out.forEach(p => {
        if (!REASONS.has(p.reason)) fail(at, `left_out ${p.name}: bad reason ${p.reason}`)
        if (!num(p.expected) || !num(p.actual)) fail(at, `left_out ${p.name}: expected/actual must be numbers or null`)
      })
    })
    ;(day.players || []).forEach((rows, s) => rows.forEach(p => {
      if (!num(p.lab_expected ?? null)) fail(at, `${p.name}: lab_expected must be a number or null`)
      if ((p.lab_expected == null) !== (p.lab_captured_at == null)) fail(at, `${p.name}: lab_captured_at must accompany lab_expected`)
    }))
    const frozen = (day.players || []).map(rows => rows.filter(p => p.lab_expected != null).length)
    if (frozen.length === 2 && frozen.some((n, s) => n !== day.lab_coverage[s][0])) fail(at, 'lab_coverage disagrees with players')
  })
  if (data.league !== undefined) {
    if (!Array.isArray(data.league)) fail('league', 'must be a list')
    else data.league.forEach((entry, i) => {
      const at = `league[${i}]`
      if (!entry || typeof entry !== 'object') { fail(at, 'must be a matchup'); return }
      if (![entry.home, entry.away].every(t => t && Number.isInteger(t.id) && typeof t.name === 'string' && typeof t.abbrev === 'string')) fail(at, 'home and away must be teams with id, name and abbrev')
      if (typeof entry.ours !== 'boolean') fail(at, 'ours must be a boolean')
      if (!Number.isInteger(entry.trials) || entry.trials <= 0) fail(at, 'trials must be a positive integer')
      if (entry.error !== undefined && (typeof entry.error !== 'string' || !entry.error)) fail(at, 'error must be a nonempty string')
      const numeric = entry.error ? num : Number.isFinite
      const percent = v => (entry.error && v === null) || (Number.isFinite(v) && v >= 0 && v <= 100)
      if (![entry.chance, entry.low, entry.high].every(percent)) fail(at, 'chance, low and high must be percentages (or null on error)')
      if (![entry.scores, entry.projected_totals, entry.margin_80].every(v => pairOf(v, numeric))) fail(at, 'scores, projected_totals and margin_80 must be numeric pairs (or nulls on error)')
      if (!Array.isArray(entry.days)) fail(at, 'days must be a list')
      else entry.days.forEach((day, d) => {
        if (!day || typeof day.date !== 'string' || !pairOf(day.expected, numeric) || !pairOf(day.games, numeric)) fail(`${at}.days[${d}]`, 'must have a date and numeric expected/games pairs')
      })
      if (entry.history !== undefined) {
        if (!Array.isArray(entry.history)) fail(at, 'history must be a list')
        else entry.history.forEach((day, d) => {
          if (!day || typeof day.date !== 'string' || !pairOf(day.actual, num)) fail(`${at}.history[${d}]`, 'must have a date and actual numbers-or-null pair')
        })
      }
    })
  }
  if (data.swings !== undefined) {
    const kinds = new Set(['news','move','scoring','clock','lineup_or_availability'])
    if (!Array.isArray(data.swings)) fail('swings', 'must be a list')
    else data.swings.forEach((s,i) => {
      const at = `swings[${i}]`
      if (!s || !kinds.has(s.primary) || typeof s.captured_at !== 'string' || typeof s.previous_at !== 'string' || !Number.isFinite(Date.parse(s.captured_at)) || ![s.chance,s.chance_before].every(v=>Number.isFinite(v)&&v>=0&&v<=100) || !Number.isFinite(s.chance_delta_pp) || typeof s.bundled !== 'boolean') { fail(at, 'invalid swing'); return }
      if (!Array.isArray(s.causes) || s.causes.some(c => !c || !kinds.has(c.kind) || ![0,1].includes(c.side) || !Number.isFinite(c.points))) fail(at, 'invalid causes')
      if (!s.contributions || [...kinds].some(k => !pairOf(s.contributions[k], Number.isFinite))) fail(at, 'invalid point contributions')
      if (s.decision_value != null && (s.decision_value.label !== 'Uncalibrated estimate' || (!Number.isFinite(s.decision_value.chance_delta_pp) && typeof s.decision_value.blocked_reason !== 'string'))) fail(at, 'invalid decision estimate')
    })
  }
  if (!requireAdditions && data.captures === undefined) return errors
  if (!Array.isArray(data.captures)) return [...errors, 'captures: missing']
  data.captures.forEach((c, i) => {
    const at = `captures[${i}]`
    if (!Number.isFinite(c.chance)) fail(at, 'chance must be a number')
    if (!pairOf(c.projected_totals, Number.isFinite) || !pairOf(c.scores, Number.isFinite)) fail(at, 'totals and scores must be numeric pairs')
    if (i && c.captured_at <= data.captures[i - 1].captured_at) fail(at, 'captures must be strictly ordered by captured_at')
  })
  return errors
}
