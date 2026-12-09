import { cmp, datePart, num, records, str, strings, timestamp, type Exercise } from './repository';
import { object, type Data } from './storage';

const muscleGroups = new Map(Object.entries({
  chest: 'Chest', lats: 'Back', 'mid back': 'Back', 'front delt': 'Shoulders',
  'lateral delt': 'Shoulders', 'rear delt': 'Shoulders', traps: 'Shoulders',
  biceps: 'Arms', triceps: 'Arms', quads: 'Quads', hamstrings: 'Hamstrings & glutes',
  glutes: 'Hamstrings & glutes', calves: 'Calves', core: 'Core',
}));
const majorMuscles = [
  'Chest', 'Lats', 'Mid Back', 'Front Delt', 'Lateral Delt', 'Rear Delt',
  'Biceps', 'Triceps', 'Quads', 'Hamstrings', 'Glutes', 'Core', 'Calves',
];
const hour = 3600000;
const day = 24 * hour;
const eastern = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York', dateStyle: 'short' });
export const localToday = (now: number) => eastern.format(now);
export const isoDay = (time: number) => new Date(time).toISOString().slice(0, 10);
export const shiftDay = (date: string, delta: number) => isoDay(timestamp(date) + delta * day);
export function weekBounds(date: string): [string, string] {
  const start = shiftDay(date, -new Date(date).getUTCDay());
  return [start, shiftDay(start, 6)];
}

export const muscleKey = (name: unknown) => str(name).trim().replaceAll('_', ' ').toLowerCase();
export const isDemanding = (ex: Data) => num(ex.fatigue_cost) >= 4;

export function planningGroup(ex: Data) {
  for (const muscle of strings(ex.primary)) {
    const group = muscleGroups.get(muscleKey(muscle));
    if (group) return group;
  }
}

export function muscleRoles(ex: Data) {
  const primary = [...new Set(strings(ex.primary).map(muscleKey))];
  const secondary = strings(ex.secondary).map(muscleKey).filter(muscle => !primary.includes(muscle));
  const stabilizes = (muscle: string) => ['core', 'lower back', 'hip flexors'].includes(muscle)
    || (muscle === 'hamstrings' && muscleKey(ex.pattern) === 'knee dominant');
  const explicit = object(ex.muscle_roles);
  return {
    primary,
    assisting: explicit?.assisting === undefined ? secondary.filter(m => !stabilizes(m))
      : strings(explicit.assisting).map(muscleKey).filter(m => !primary.includes(m)),
    stabilizing: explicit?.stabilizing === undefined ? secondary.filter(stabilizes)
      : strings(explicit.stabilizing).map(muscleKey).filter(m => !primary.includes(m)),
  };
}

export type Counts = Record<string, number>;
export function credits(ex: Data, byFocus = false, direct = false): Counts {
  const roles = muscleRoles(ex);
  const counts: Counts = {};
  for (const role of ['primary', 'assisting'] as const) {
    if (direct && role === 'assisting') continue;
    for (const muscle of roles[role]) {
      const group = muscleGroups.get(muscle);
      if (!group) continue;
      const key = !byFocus ? group : group !== 'Back' ? muscle
        : muscleKey(ex.pattern) === 'vertical pull' ? 'vertical pull' : 'row';
      counts[key] = Math.max(counts[key] ?? 0, role === 'primary' ? 1 : 0.5);
    }
  }
  return counts;
}

export function add(counts: Counts, key: string, value: number) {
  counts[key] = (counts[key] ?? 0) + value;
}

export function workingSet(set: Data) {
  return !set.is_warmup && !set.warmup && !['warmup', 'warm-up'].includes(str(set.set_type).toLowerCase()) && num(set.reps) > 0;
}

export function* weeklySets(activities: Data[], sessions: Data[], start: string, end: string) {
  const byId = new Map(sessions.filter(s => s.session_id && !s.deleted_at).map(s => [s.session_id, s]));
  for (const activity of activities) {
    const date = datePart(activity.activity_date);
    if (activity.activity_type !== 'lift' || activity.deleted_at || !date || date < start || date > end) continue;
    const session = byId.get(activity.session_id);
    const sessionDate = datePart(session?.session_date);
    if (!session || (sessionDate && sessionDate !== date)) continue;
    byId.delete(activity.session_id);
    yield* records(session.completed_sets).filter(workingSet);
  }
}

export function sessionTime(session: Data, fallback: unknown = session.session_date): number {
  for (const value of [session.finished_at, session.started_at, fallback]) {
    const time = timestamp(value);
    if (Number.isFinite(time)) return time;
  }
  return NaN;
}

export interface Recency {
  muscle_group: string;
  hours_since_last_trained: number | null;
  recovery_window_hours: number;
  is_past_recovery: boolean;
}

export function recency(activities: Data[], sessions: Data[], library: Map<string, Exercise>, now: number): Recency[] {
  const byId = new Map(sessions.filter(s => !s.deleted_at).map(s => [s.session_id, s]));
  const trained = new Map<string, { at: number; hours: number }>();
  for (const act of activities) {
    if (act.activity_type !== 'lift' || act.deleted_at || !act.activity_date || !act.session_id) continue;
    const session = byId.get(act.session_id);
    if (!session) continue;
    const at = sessionTime(session, act.activity_date);
    if (!Number.isFinite(at)) continue;
    for (const set of records(session.completed_sets)) {
      if (!workingSet(set)) continue;
      const ex = library.get(str(set.exercise_id));
      if (!ex) continue;
      const roles = muscleRoles(ex);
      for (const role of ['primary', 'assisting'] as const) {
        const hours = Math.trunc(num(ex.recovery_hours, 48)) * (role === 'primary' ? 1 : 0.5);
        for (const muscle of roles[role]) {
          const prev = trained.get(muscle);
          if (!prev || at + hours * hour > prev.at + prev.hours * hour) trained.set(muscle, { at, hours });
        }
      }
    }
  }
  return majorMuscles.map(muscle_group => {
    const last = trained.get(muscleKey(muscle_group));
    const elapsed = last ? (now - last.at) / hour : null;
    const window = last?.hours ?? 48;
    return { muscle_group, hours_since_last_trained: elapsed, recovery_window_hours: window, is_past_recovery: elapsed === null || elapsed >= window };
  });
}

function recovered(recency?: Recency) {
  return !recency || recency.is_past_recovery
    || (recency.hours_since_last_trained !== null && recency.hours_since_last_trained + 1 >= recency.recovery_window_hours);
}

export interface Candidate {
  ex: Exercise;
  group: string;
  credits: Counts;
  focus: Counts;
  direct: Counts;
  roles: ReturnType<typeof muscleRoles>;
  sets: number;
  recovery: number;
}

export function candidate(ex: Exercise, sets: number): Candidate[] {
  const group = planningGroup(ex);
  return group ? [{
    ex, group, sets, credits: credits(ex), focus: credits(ex, true),
    direct: credits(ex, true, true), roles: muscleRoles(ex), recovery: num(ex.recovery_hours, 48),
  }] : [];
}

interface Policy {
  pending: Counts;
  targets: Counts;
  focuses: Counts;
  priorities: Set<string>;
  lastDone: Map<string, number>;
  recency: Map<string, Recency>;
  now: number;
  reservations: Map<string, Counts>;
  urgency: Counts;
  setLimit: number;
}

export function choose(candidates: Candidate[], policy: Policy) {
  const { pending, targets, focuses, priorities, lastDone, recency, now, reservations, urgency, setLimit } = policy;
  const choices = [];
  for (const candidate of candidates) {
    const { ex, group, roles } = candidate;
    if (roles.primary.some(m => !recovered(recency.get(m)))) continue;
    const done = lastDone.get(ex.id);
    const hours = done === undefined ? Infinity : (now - done) / hour;
    if (hours + 1 < candidate.recovery) continue;
    const reserved: Counts = {};
    if (!priorities.has(ex.id)) {
      for (const [id, credits] of reservations) {
        if (id !== ex.id) for (const [key, count] of Object.entries(credits)) add(reserved, key, count);
      }
    }
    const room = Math.ceil(Math.max(0, (targets[group] ?? 0) - (pending[group] ?? 0) - (reserved[group] ?? 0)));
    const sets = Math.min(candidate.sets, room, setLimit);
    if (sets < 1) continue;
    let benefit = 0, spill = 0, overlap = 0;
    for (const [key, credit] of Object.entries(candidate.credits)) {
      const target = targets[key] ?? 0;
      if (target <= 0) continue;
      const dose = sets * credit;
      const remaining = Math.max(0, target - (pending[key] ?? 0));
      benefit += Math.min(remaining, dose) / target;
      spill += Math.max(0, dose - remaining) / target;
      if (key !== group) {
        const unreserved = Math.max(0, remaining - (reserved[key] ?? 0));
        overlap += Math.max(0, Math.min(dose, remaining) - unreserved) / target;
      }
    }
    const fatigue = roles.assisting.filter(m => !recovered(recency.get(m))).length * 0.5;
    const load = Object.entries(candidate.focus).reduce((sum, [key, credit]) => sum + (focuses[key] ?? 0) * credit, 0);
    const score = benefit * Math.min(1, hours / 96) - 0.25 * spill - 0.15 * fatigue - 0.5 * overlap;
    choices.push({ candidate, sets, due: priorities.has(ex.id), urgency: urgency[group] ?? 0,
      score, recent: hours < 72, load, done: done ?? -Infinity });
  }
  return choices.sort((a, b) => Number(b.due) - Number(a.due) || b.urgency - a.urgency || b.score - a.score
    || Number(a.recent) - Number(b.recent) || a.load - b.load || a.done - b.done
    || cmp(a.candidate.ex.name, b.candidate.ex.name) || cmp(a.candidate.ex.id, b.candidate.ex.id))[0];
}

export function applyChoice(pending: Counts, focuses: Counts, candidate: Candidate, sets: number) {
  add(pending, candidate.group, sets);
  for (const [key, credit] of Object.entries(candidate.direct)) add(focuses, key, sets * credit);
}

export function forecast(candidates: Candidate[], pending: Counts, targets: Counts, focuses: Counts, priorities: Set<string>) {
  const policy: Policy = { pending: { ...pending }, focuses: { ...focuses }, targets, priorities: new Set(priorities),
    lastDone: new Map(), recency: new Map(), now: 0, reservations: new Map(), urgency: {}, setLimit: Infinity };
  let total = 0;
  let remaining = candidates;
  while (remaining.length) {
    const choice = choose(remaining, policy);
    if (!choice) break;
    total += choice.sets;
    applyChoice(policy.pending, policy.focuses, choice.candidate, choice.sets);
    policy.priorities.delete(choice.candidate.ex.id);
    remaining = remaining.filter(candidate => candidate !== choice.candidate);
  }
  return total;
}

export function station(ex: Data) {
  if (ex.superset_station != null) {
    const explicit = str(ex.superset_station).trim().toLowerCase();
    return explicit === 'none' ? '' : explicit;
  }
  const equipment = str(ex.equipment).trim().toLowerCase();
  if (['cable', 'cables'].includes(equipment)) return 'cable_area';
  if (['dumbbell', 'dumbbells'].includes(equipment)) return 'dumbbell_area';
  return null;
}

export function ordering(ex: Data) {
  const primary = strings(ex.primary).map(muscleKey);
  const pattern = muscleKey(ex.pattern);
  if (primary.includes('core') || pattern === 'core') return 5;
  if (['knee dominant', 'hip hinge'].includes(pattern)) return 2;
  if (['horizontal push', 'vertical push', 'horizontal pull', 'vertical pull'].includes(pattern)) return 1;
  if (pattern === 'isolation legs' || primary.some(m => ['quads', 'hamstrings', 'glutes', 'calves', 'adductors', 'abductors'].includes(m))) return 4;
  return 3;
}
