import { expect, test, vi } from 'vitest';
import { weeklySummary } from '../src/activity';
import * as policy from '../src/planning';
import { add, credits, isDemanding, shiftDay, type Counts } from '../src/planning';
import { history, rank } from '../src/ranking';
import { Repository, num, tables, userId } from '../src/repository';
import { harness } from './harness';

interface Experiment {
  groupCap?: number;
  groupScope?: 'main' | 'primary';
  pacing?: boolean;
  recoveryGraceMinutes?: number;
}

function simulate(weeks: number, extraFavorite = false, focus = false, experiment: Experiment = {}) {
  const app = harness();
  try {
    const repo = new Repository(app.storage);
    const library = new Map(repo.library().map(ex => [ex.id, ex]));
    const targets = repo.saveProfile({ working_time_per_set_seconds: 75,
      disabled_exercise_ids: focus ? ['ab_wheel', 'chest_fly_cable', 'chest_fly_machine', 'reverse_fly_machine'] : [],
    }).weekly_set_targets;
    const favorites = ['bench_barbell', 'squat_barbell', ...(extraFavorite ? ['pullup'] : [])];
    for (const id of favorites) repo.updateOverride(id, { favorite: true });
    const report = [];
    const lastFinish = new Map<string, number>();
    for (let week = 0; week < weeks; week++) {
      const completedFocus: Counts = {};
      const chosen = new Set<string>();
      for (let weekday = 0; weekday < 5; weekday++) {
        const date = shiftDay('2026-11-16', week * 7 + weekday);
        const now = Date.parse(date + 'T23:00:00Z');
        const { ranked } = runPlan(repo, now, experiment);
        const seconds = ranked.reduce((sum, row) => sum + row.total_time_seconds, 0);
        expect(ranked.length, date).toBeGreaterThan(0);
        expect(seconds).toBeLessThanOrEqual(1800);
        expect(new Set(ranked.map(row => row.primary_muscle)).size).toBeLessThanOrEqual(3);
        expect(ranked.filter(row => isDemanding(library.get(row.id) ?? {})).length).toBeLessThanOrEqual(2);
        expect(new Set(ranked.map(row => row.substitute_group_id)).size).toBe(ranked.length);
        const before = weeklySummary(repo, date);
        const pending = Object.fromEntries(before.muscle_groups.map(row => [row.muscle_group, row.sets_logged]));
        if (weekday === 0) expect(Object.values(pending).every(sets => sets === 0)).toBe(true);
        const finished = now + seconds * 1000;
        const sets = ranked.flatMap(row => {
          expect(row.target_sets).toBeGreaterThanOrEqual(1);
          expect(row.target_sets).toBeLessThanOrEqual(3);
          add(pending, row.primary_muscle, row.target_sets);
          expect(pending[row.primary_muscle]).toBeLessThanOrEqual(targets[row.primary_muscle]);
          const exercise = library.get(row.id);
          if (!exercise) throw new Error('Ranker returned an unknown exercise');
          const previous = lastFinish.get(row.id);
          if (previous !== undefined) expect((now - previous) / 3600000 + 1 + (experiment.recoveryGraceMinutes ?? 0) / 60).toBeGreaterThanOrEqual(num(exercise.recovery_hours, 48));
          lastFinish.set(row.id, finished);
          chosen.add(row.id);
          for (const [focus, amount] of Object.entries(credits(exercise, true, true))) add(completedFocus, focus, row.target_sets * amount);
          return Array.from({ length: row.target_sets }, (_, index) => ({
            exercise_id: row.id, reps: row.target_reps || 8, weight: row.target_weight, set_number: index + 1,
          }));
        });
        const session_id = 'simulation-' + date;
        repo.write(tables.sessions, { user_id: userId, session_id, session_date: date, completed_sets: sets,
          started_at: new Date(now).toISOString(), finished_at: new Date(finished).toISOString() });
        repo.write(tables.activities, { user_id: userId, session_id, activity_type: 'lift', activity_date: date });
        const after = weeklySummary(repo, date);
        expect(after.muscle_groups.map(row => row.sets_logged)).toEqual(Object.values(pending));
        if (weekday === 4 && !Object.keys(experiment).length) {
          expect(pending).toEqual(targets);
          expect(favorites.every(id => chosen.has(id))).toBe(true);
          if (focus) {
            expect(completedFocus.hamstrings).toBeGreaterThanOrEqual(3);
            expect(completedFocus.core).toBeGreaterThanOrEqual(3);
          }
        }
        report.push(ranked);
      }
    }
    return report;
  } finally { app.close(); }
}

function runPlan(repo: Repository, now: number, experiment: Experiment) {
  const prior = history(repo.sessions());
  const run = () => rank(repo, prior, now, undefined, 1800);
  if (!Object.keys(experiment).length) return run();

  const original = policy.choose;
  const groups = new Set<string>();
  const working = repo.profile().working_time_per_set_seconds;
  const overrides = repo.overrides();
  let seconds = 0;
  let left: number | undefined;
  const groupKeys = (candidate: policy.Candidate) => experiment.groupScope === 'primary'
    ? Object.keys(credits(candidate.ex, false, true)) : [candidate.group];
  const spy = vi.spyOn(policy, 'choose').mockImplementation((candidates, rules) => {
    if (rules.now !== now) return original(candidates, rules);
    const cap = experiment.groupCap ?? Infinity;
    const allowed = candidates.filter(candidate => new Set([...groups, ...groupKeys(candidate)]).size <= cap);
    if (experiment.pacing && left === undefined) {
      const remainingVisits = Math.max(1, 6 - new Date(now).getUTCDay());
      left = Math.ceil(policy.forecast(allowed, rules.pending, rules.targets, rules.focuses, rules.priorities) / (remainingVisits * 3)) * 3;
    }
    const grace = (experiment.recoveryGraceMinutes ?? 0) / 60;
    const recency = new Map([...rules.recency].map(([key, row]) => [key, {
      ...row,
      is_past_recovery: row.is_past_recovery || (row.hours_since_last_trained !== null
        && row.hours_since_last_trained + grace >= row.recovery_window_hours),
    }]));
    const lastDone = new Map([...rules.lastDone].map(([id, at]) => [id, at - grace * 3600000]));
    const choice = original(allowed, { ...rules, recency, lastDone, setLimit: Math.min(rules.setLimit, left ?? Infinity) });
    if (choice) {
      const { candidate, sets } = choice;
      const rest = num(overrides.get(candidate.ex.id)?.rest_seconds ?? candidate.ex.rest_seconds, 90);
      if (seconds + sets * (working + rest) <= 1800) {
        seconds += sets * (working + rest);
        for (const group of groupKeys(candidate)) groups.add(group);
      }
      if (left !== undefined) left -= sets;
    }
    return choice;
  });
  try { return run(); }
  finally { spy.mockRestore(); }
}

test('five 30-minute sessions meet all goals while respecting recovery and weekly quotas', () => {
  expect(simulate(1)).toHaveLength(5);
});
test('second week resets coverage and favorites while retaining history and reproducing the same plan', () => {
  const first = simulate(2);
  expect(first).toHaveLength(10);
  expect(simulate(2)).toEqual(first);
});
test('focused weeks include direct hamstring and core work and avoid duplicate substitute variants', () => {
  expect(simulate(2, false, true)).toHaveLength(10);
});
test('both weeks meet all targets with three demanding favorites and two demanding lifts per session', () => {
  expect(simulate(2, true)).toHaveLength(10);
});

test('simulation-only pacing and recovery experiments are bounded and leave the baseline intact', () => {
  const baseline = simulate(1);
  expect(simulate(1, false, false, { pacing: true, recoveryGraceMinutes: 60 })).toHaveLength(5);
  expect(simulate(1)).toEqual(baseline);
});

test.each([
  { cap: 2, scope: 'main' }, { cap: 3, scope: 'main' },
  { cap: 2, scope: 'primary' }, { cap: 3, scope: 'primary' },
] as const)('simulation-only group cap is respected ($cap $scope)', ({ cap, scope }) => {
  const days = simulate(2, false, false, { groupCap: cap, groupScope: scope });
  for (const day of days) {
    const groups = new Set(day.flatMap(row => scope === 'primary'
      ? Object.keys(credits({ primary: row.primary }, false, true)) : [row.primary_muscle]));
    expect(groups.size).toBeLessThanOrEqual(cap);
  }
});
