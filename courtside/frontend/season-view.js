// Teams for one form mode, best title odds first, with an expected finishing place.
export function seasonTeams(data, mode) {
  return [...(data?.modes?.[mode]?.teams || [])].map(team => ({
    ...team, expectedPlace: team.place_pct.reduce((sum, p, i) => sum + p * (i + 1), 0) / 100,
  })).sort((a, b) => b.title_pct - a.title_pct || b.playoff_pct - a.playoff_pct || a.expectedPlace - b.expectedPlace)
}

// The server picks the private forecast: season-v2.1 when its freeze matches the
// live capture, else a labeled season-v1 fallback. Public exports never see this.
export function privateSeason(live, mode = 'balanced') {
  const forecast = live?.forecast
  if (forecast && !forecast.fallback && forecast.teams?.length) {
    const records = new Map((live.modes?.balanced?.teams || []).map(t => [t.id, t.record_now]))
    const teams = [...forecast.teams].sort((a, b) => b.title_pct - a.title_pct || b.playoff_pct - a.playoff_pct)
    return {version: forecast.label, promoted: true, rangeLabel: forecast.range_label, fourWeek: forecast.four_week,
      teams: teams.map(t => ({...t, record_now: records.get(t.id)}))}
  }
  return {version: 'Season v1', promoted: false, reason: forecast?.reason, teams: seasonTeams(live, mode)}
}

// Season v3 shadow arms beside season-v2.1, for the eye test only (never promoted;
// one league cannot resolve their TUNE-sized differences).
export const SHADOW_NAMES = {v3_offset_bands: 'Offset bands', v3_x1: 'Bands + activity', v3_minutes: 'Recent minutes'}
const SHADOW_HELP = {v3_offset_bands: 'Margins widened more the further ahead the week', v3_x1: 'Offset bands plus a shift toward more active managers',
  v3_minutes: 'Season v2.1 with each player\u2019s mean following their last five games of minutes (the climb\u2019s accepted step)'}
export function seasonShadows(forecast) {
  const arms = (forecast?.shadows || []).filter(s => s.teams?.length)
  if (!arms.length || !forecast.teams?.length) return null
  const byArm = arms.map(s => ({...s, name: SHADOW_NAMES[s.arm] || s.arm, byId: new Map(s.teams.map(t => [t.id, t]))}))
  return {arms: byArm.map(({arm, name}) => ({arm, name, help: SHADOW_HELP[arm]})),
    rows: forecast.teams.map(t => ({id: t.id, name: t.name, base: t.playoff_pct, arms: byArm.map(s => s.byId.get(t.id)?.playoff_pct ?? null)}))}
}

// The season prospective record, pooled across code versions when churn split it (descriptive).
export function seasonTrack(evidence) {
  const horizons = evidence?.pooled?.horizons || evidence?.horizons
  const four = horizons?.['4w'], models = four?.models
  if (!four) return null
  const brier = v => Number.isFinite(v) ? v.toFixed(3) : null
  const ours = brier(models?.v2_scaled?.win_brier), v1 = brier(models?.v1?.win_brier)
  return `Season v2.1: ${four.n_finished_matchups} of ${evidence.target_matchups ?? 60} four-week matchups scored${ours && v1 ? `; Brier v2.1 ${ours}, v1 ${v1}` : ''}${evidence.pooled ? ` (pooled across ${evidence.pooled.versions} code versions, descriptive)` : ''}.`
}
