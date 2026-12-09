import { add, applyChoice, candidate, choose, credits, forecast, isDemanding, isoDay, localToday, muscleKey,
  ordering, planningGroup, recency, sessionTime, shiftDay, station, weekBounds, weeklySets, workingSet, type Counts } from './planning';
import { cmp, num, records, round, str, strings, type Exercise, type Repository } from './repository';
import { object, type Data } from './storage';

const defaults = { target_reps: 0, target_weight: 0, last_exercise_weight: 0, weight_unit: 'lb', seeded_reps: [] as number[], seeded_weights: [] as number[] };
function schemaForSets(sets: Data[]) {
  const ordered = sets.toSorted((a, b) => num(a.set_number) - num(b.set_number));
  const last = ordered.at(-1);
  const weight = num(last?.weight);
  return {
    target_reps: Math.trunc(num(last?.reps)), target_weight: weight, last_exercise_weight: weight,
    weight_unit: str(last?.weight_unit) || 'lb',
    seeded_reps: ordered.slice(0, 3).map(s => Math.trunc(num(s.reps))),
    seeded_weights: ordered.slice(0, 3).map(s => num(s.weight)),
  };
}

export function history(sessions: Data[]) {
  const latest = new Map<string, { at: number; sets: Data[] }>();
  const previewSets = new Map<string, { at: number; sets: Data[] }>();
  for (const session of sessions) {
    if (session.deleted_at) continue;
    const at = sessionTime(session);
    if (!Number.isFinite(at)) continue;
    for (const set of records(session.completed_sets)) {
      const id = str(set.exercise_id);
      if (!id) continue;
      if (workingSet(set)) append(latest, id, at, set);
      if (Math.trunc(num(set.reps)) > 0) append(previewSets, id, at, set);
    }
  }
  return { latest, previewSets };
}

function append(index: Map<string, { at: number; sets: Data[] }>, id: string, at: number, set: Data) {
  const current = index.get(id);
  if (!current || at > current.at) index.set(id, { at, sets: [set] });
  else if (at === current.at) current.sets.push(set);
}

function base(ex: Exercise, rank: number) {
  return {
    rank, ordering: ordering(ex), id: ex.id, name: ex.name,
    equipment: str(ex.equipment), pattern: str(ex.pattern), primary: strings(ex.primary), secondary: strings(ex.secondary),
    superset_with: strings(ex.superset_with), substitutes: strings(ex.substitutes),
    substitute_group_id: str(ex.substitute_group_id) || ex.id, superset_station: station(ex),
  };
}

export function selectable(repo: Repository, { latest }: ReturnType<typeof history>) {
  const disabled = new Set(repo.profile().disabled_exercise_ids);
  const overrides = repo.overrides();
  return repo.library().filter(ex => !disabled.has(ex.id)).toSorted((a, b) => cmp(a.name, b.name)).map((ex, index) => {
    const override = overrides.get(ex.id);
    const previous = latest.get(ex.id);
    const schema = previous ? schemaForSets(previous.sets) : undefined;
    const sets = Math.max(1, Math.trunc(num(override?.default_sets, 3)));
    const reps = override?.rep_range ?? (schema?.target_reps || ex.reps || [8, 12]);
    const weight = num(override?.working_weight ?? schema?.target_weight ?? object(ex.seeded_weight)?.value);
    return {
      ...base(ex, index + 1), primary_muscle: Object.keys(credits({ ...ex, secondary: [] }))[0] ?? '',
      target_sets: sets, target_reps: Math.trunc(num(Array.isArray(reps) ? reps.at(-1) : reps)),
      target_weight: weight, last_exercise_weight: schema?.last_exercise_weight ?? weight,
      weight_unit: str(override?.weight_unit, schema?.weight_unit ?? 'lb'),
      working_set_time_seconds: 90, rest_time_seconds: 90, total_time_seconds: sets * 180,
      planned_sets: sets, estimated_work_seconds: sets * 90, weekly_coverage_before: 0, weekly_coverage_after: 0,
      last_done_at: null, reason: 'Available for manual selection.',
      seeded_reps: schema?.seeded_reps.slice(0, sets) ?? [], seeded_weights: schema?.seeded_weights.slice(0, sets) ?? [],
      notes: str(override?.notes) || str(ex.notes),
    };
  });
}

export function rank(repo: Repository, { latest }: ReturnType<typeof history>, now: number, allowed = repo.library(), budget?: number) {
  const profile = repo.profile();
  const workingTime = profile.working_time_per_set_seconds;
  const targets = profile.weekly_set_targets;
  const disabled = new Set(profile.disabled_exercise_ids);
  const overrides = repo.overrides();
  const library = new Map(repo.library().map(ex => [ex.id, ex]));
  const today = localToday(now);
  const [start, end] = weekBounds(today);
  const recentFrom = shiftDay(isoDay(now), -7);
  const recent = repo.sessions(recentFrom, '9999-12-31');
  const recencies = recency(repo.activities(recentFrom, '9999-12-31'), recent, library, now);
  const recencyMap = new Map(recencies.map(item => [muscleKey(item.muscle_group), item]));
  const pending: Counts = {}, focuses: Counts = {}, done: Counts = {};
  for (const set of weeklySets(repo.activities(start, end), recent, start, end)) {
    const ex = library.get(str(set.exercise_id));
    if (!ex) continue;
    const group = planningGroup(ex);
    if (group) add(pending, group, 1);
    add(done, ex.id, 1);
    for (const [focus, credit] of Object.entries(credits(ex, true, true))) add(focuses, focus, credit);
  }
  const candidates = allowed.filter(ex => !disabled.has(ex.id))
    .flatMap(ex => candidate(ex, Math.max(1, Math.trunc(num(overrides.get(ex.id)?.default_sets, 3)))));
  const priorities = new Set(candidates.filter(({ ex }) => overrides.get(ex.id)?.favorite && !done[ex.id]).map(({ ex }) => ex.id));
  const reservations = new Map(candidates.filter(({ ex, group }) => priorities.has(ex.id) && targets[group] - (pending[group] ?? 0) >= 1)
    .map(({ ex, group, sets }) => [ex.id, { [group]: sets }]));
  const weekday = new Date(today).getUTCDay();
  const visitsLeft = weekday === 0 ? 5 : Math.max(1, 6 - weekday);
  const remainingSets = forecast(candidates, pending, targets, focuses, priorities);
  const dailyLimit = remainingSets ? Math.max(3, Math.ceil(remainingSets / (visitsLeft * 3)) * 3) : 0;
  const urgency: Counts = {};
  for (const [group, target] of Object.entries(targets)) {
    const members = candidates.filter(c => c.group === group);
    if (!members.length) continue;
    const visits = Math.ceil(Math.max(0, target - (pending[group] ?? 0)) / 3);
    const gap = Math.ceil(Math.min(...members.map(c => c.recovery)) / 24);
    const span = 1 + Math.max(0, visits - 1) * gap;
    urgency[group] = visits > 1 && span >= visitsLeft ? span / visitsLeft : 0;
  }
  const lastDone = new Map([...latest].map(([id, value]) => [id, value.at]));
  const selectedGroups = new Set<string>();
  const ranked = [];
  let remaining = candidates, selected = 0, demanding = 0;
  while (remaining.length && selected < dailyLimit) {
    const options = demanding < 2 ? remaining : remaining.filter(c => !isDemanding(c.ex));
    const policy = { pending, focuses, targets, priorities, lastDone, recency: recencyMap, now, reservations, urgency, setLimit: dailyLimit - selected };
    const pool = selectedGroups.size >= 2 ? options.filter(c => selectedGroups.has(c.group)) : options;
    const choice = choose(pool, policy) ?? (selectedGroups.size === 2 ? choose(options, policy) : undefined);
    if (!choice) break;
    const { candidate: picked, sets } = choice;
    const { ex, group } = picked;
    remaining = remaining.filter(c => c !== picked);
    const override = overrides.get(ex.id);
    const rest = Math.max(0, Math.trunc(num(override?.rest_seconds ?? ex.rest_seconds, 90)));
    const duration = sets * (workingTime + rest);
    if (budget !== undefined) {
      if (duration > budget) continue;
      budget -= duration;
    }
    const fields = base(ex, ranked.length + 1);
    remaining = remaining.filter(c => (str(c.ex.substitute_group_id) || c.ex.id) !== fields.substitute_group_id);
    selectedGroups.add(group);
    selected += sets;
    demanding += Number(isDemanding(ex));
    reservations.delete(ex.id);
    const favorite = priorities.delete(ex.id);
    const target = targets[group] ?? 10;
    const logged = pending[group] ?? 0;
    applyChoice(pending, focuses, picked, sets);
    const previous = latest.get(ex.id);
    ranked.push({
      ...fields, ...(previous ? schemaForSets(previous.sets) : defaults),
      primary_muscle: group, target_sets: sets, working_set_time_seconds: workingTime,
      rest_time_seconds: rest, total_time_seconds: duration, planned_sets: sets, estimated_work_seconds: sets * workingTime,
      weekly_coverage_before: round(logged / target, 4), weekly_coverage_after: round(pending[group] / target, 4),
      last_done_at: previous ? new Date(previous.at).toISOString().replace(/\.000Z$/, '').replace(/(\.\d{3})Z$/, '$1000').replace(/Z$/, '') : null,
      reason: (favorite ? 'Weekly favorite due; ' : '') + `${group} coverage ${logged}/${target}; `
        + `${sets} sets selected for remaining coverage, recovery and rotation; `
        + Object.entries(picked.credits).map(([key, amount]) => `${key} +${sets * amount}`).join(', ') + '.',
      notes: str(override?.notes),
    });
  }
  return { ranked, recencies };
}
