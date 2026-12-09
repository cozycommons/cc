import { isDemanding, ordering, station } from './planning';
import { history, rank } from './ranking';
import { cmp, num, round, shortId, str, strings, type Exercise, type Repository } from './repository';
import { object } from './storage';

export const budgets: Record<string, number> = { low: 1800, medium: 2700, high: 3600 };

export function sessionExercise(repo: Repository, ex: Exercise, working: number, plannedSets?: number, seed?: { sets: Record<string, unknown>[] }) {
  const override = repo.overrides().get(ex.id);
  const weight = object(ex.seeded_weight);
  const target_sets = plannedSets ?? Math.trunc(num(override?.default_sets, 3));
  const rest_seconds = Math.trunc(num(override?.rest_seconds ?? ex.rest_seconds, 90));
  return {
    exercise_id: ex.id, exercise_name: ex.name, target_sets, target_reps: override?.rep_range ?? ex.reps ?? [8, 12],
    target_weight: override?.working_weight ?? weight?.value ?? null,
    weight_unit: override?.working_weight === undefined ? str(weight?.unit, 'lb') : str(override.weight_unit, 'lb'),
    rest_seconds, form_cue: str(ex.cue), estimated_minutes: round(target_sets * (working + rest_seconds) / 60, 1),
    seeded_reps: seed?.sets.map(set => Math.trunc(num(set.reps))) ?? [],
    seeded_weights: seed?.sets.map(set => num(set.weight)) ?? [], notes: str(override?.notes),
  };
}

export function preview(repo: Repository, past: ReturnType<typeof history>, now: number, budget: string, tomorrow: string[]) {
  const allowed = repo.library().filter(ex => {
    const impact = object(ex.next_day_impact);
    return !tomorrow.some(type => (type === 'run' || type === 'muay_thai') && impact?.[type] === 'high');
  });
  const { ranked, recencies } = rank(repo, past, now, allowed, budgets[budget]);
  const selected = ranked.toSorted((a, b) => a.ordering - b.ordering);
  const library = new Map(allowed.map(ex => [ex.id, ex]));
  const working = repo.profile().working_time_per_set_seconds;
  const paired = new Set<string>();
  const blocks = [];
  let minutes = 0, sets = 0;
  for (const item of selected) {
    if (paired.has(item.id)) continue;
    const ex = library.get(item.id);
    if (!ex) continue;
    paired.add(item.id);
    const partner = selected.find(other => !paired.has(other.id) && item.ordering === other.ordering
      && item.superset_station && item.superset_station === other.superset_station && item.superset_with.includes(other.id));
    const partnerExercise = partner && library.get(partner.id);
    const exercises = [sessionExercise(repo, ex, working, item.target_sets, past.previewSets.get(ex.id))];
    if (partner && partnerExercise) {
      paired.add(partner.id);
      exercises.push(sessionExercise(repo, partnerExercise, working, partner.target_sets, past.previewSets.get(partner.id)));
    }
    const block_index: number = blocks.length;
    const estimated = exercises.reduce((sum, ex) => sum + ex.estimated_minutes, 0);
    sets += exercises.reduce((sum, ex) => sum + ex.target_sets, 0);
    minutes += estimated;
    blocks.push({
      block_index, block_label: block_index < 26 ? String.fromCharCode(65 + block_index) : `Block ${block_index + 1}`,
      is_superset: exercises.length === 2, exercises, estimated_minutes: round(estimated, 1),
    });
  }
  return { session_id: shortId(), time_budget: budget, tomorrow_activities: tomorrow, muscle_recency: recencies,
    total_estimated_minutes: round(minutes, 1), total_sets: sets, blocks };
}

export function alternatives(repo: Repository, id: string, sessionIds: string[]) {
  const library = repo.library();
  const source = library.find(ex => ex.id === id);
  if (!source) return [];
  const disabled = new Set(repo.profile().disabled_exercise_ids);
  const adjacent = new Set(sessionIds.filter(other => other !== id));
  const demanding = library.filter(ex => adjacent.has(ex.id) && isDemanding(ex)).length;
  return library.filter(ex => ex.id !== id && !disabled.has(ex.id) && !adjacent.has(ex.id)
    && ex.pattern === source.pattern && (demanding < 2 || !isDemanding(ex)))
    .map(ex => {
      const compatible = strings(ex.superset_with).some(other => adjacent.has(other));
      const direct = strings(source.substitutes).includes(ex.id);
      return { ex, compatible, score: Number(direct) * 3 + Number(compatible) * 2,
        reason: [direct && 'direct substitute', compatible && 'superset compatible'].filter(Boolean).join('; ') || 'same movement pattern' };
    }).sort((a, b) => b.score - a.score || cmp(a.ex.name, b.ex.name)).map(({ ex, compatible, reason }, index) => ({
      exercise_id: ex.id, exercise_name: ex.name, pattern: str(ex.pattern), rank: index + 1, reason, is_superset_compatible: compatible,
    }));
}
