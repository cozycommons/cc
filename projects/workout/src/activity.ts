import { type z } from 'zod';
import { add, planningGroup, shiftDay, weekBounds, weeklySets } from './planning';
import { type Repository, cmp, datePart, groups, nowISO, num, records, round, shortId, str, tables, userId } from './repository';
import { type Data } from './storage';
import { ApiError, type complete, type editActivity, type run, type thai } from './schemas';

function activityEntry(row: Data) {
  const duration = num(row.duration_minutes);
  const distance = row.distance == null ? null : num(row.distance);
  const unit = row.distance_unit ?? null;
  const pace = row.activity_type === 'run' && distance && duration ? duration / distance : null;
  const minutes = Math.trunc(pace ?? 0);
  const seconds = Math.trunc(((pace ?? 0) - minutes) * 60);
  return {
    id: row.id, activity_type: row.activity_type, date: datePart(row.activity_date), start_time: row.start_time ?? null,
    duration_minutes: duration, session_id: row.session_id ?? null, distance, distance_unit: unit,
    pace_per_unit: row.pace_per_unit == null ? null : num(row.pace_per_unit), session_type: row.session_type ?? null,
    note: str(row.note), created_at: row.created_at, pace_display: pace === null ? null
      : `${minutes}:${String(seconds).padStart(2, '0')} /${unit || 'mi'}`,
  };
}

function newActivity(type: string, date: string, fields: Data) {
  return {
    user_id: userId, id: shortId(), activity_type: type, activity_date: date, start_time: null,
    duration_minutes: 0, session_id: null, distance: null, distance_unit: null,
    pace_per_unit: null, session_type: null, note: '', ...fields,
  };
}

function durationBetween(start: unknown, end: unknown) {
  const naive = (v: unknown) => Date.parse(str(v).replace(/(?:Z|[+-]\d{2}:?\d{2})$/, '') + 'Z');
  return (naive(end) - naive(start)) / 60000;
}

export function finish(repo: Repository, payload: z.infer<typeof complete>) {
  if (!payload.session_id) throw new ApiError(400, 'Completed workout requires a session_id');
  const { date, ...fields } = payload;
  return repo.storage.transaction(() => {
    const session = repo.session(payload.session_id)?.value
      ?? repo.write(tables.sessions, { ...fields, user_id: userId, session_date: date });
    const [existing] = repo.select(tables.activities, { user_id: userId, session_id: payload.session_id, activity_type: 'lift' });
    const activity = existing?.value ?? repo.write(tables.activities, newActivity('lift', str(session.session_date), {
      session_id: payload.session_id, start_time: session.started_at, note: session.note,
      duration_minutes: round(Math.max(0, durationBetween(session.started_at, session.finished_at)), 1),
    }));
    repo.clearActive(payload.session_id);
    return activityEntry(activity);
  });
}

export function logMovement(repo: Repository, type: 'run' | 'muay_thai', payload: z.infer<typeof run> | z.infer<typeof thai>) {
  const { date, ...fields } = payload;
  const pace = 'distance' in fields ? round(fields.duration_minutes / fields.distance, 2) : null;
  return activityEntry(repo.write(tables.activities, newActivity(type, date, { ...fields, pace_per_unit: pace })));
}

export function updateActivity(repo: Repository, id: string, payload: z.infer<typeof editActivity>) {
  const { date, started_at, finished_at, completed_sets, ...fields } = payload;
  return repo.storage.transaction(() => {
    const existingRows = repo.select(tables.activities, { id, user_id: userId });
    if (!existingRows.length) throw new ApiError(404, 'Activity not found');
    const minutes = durationBetween(started_at, finished_at);
    let duration = fields.duration_minutes ?? 0;
    if (fields.activity_type === 'lift' && fields.session_id && Number.isFinite(minutes)) {
      const session = repo.session(fields.session_id);
      if (session) repo.write(tables.sessions, {
        completed_sets: completed_sets || [], started_at, finished_at, session_date: date,
        note: fields.note, time_budget: 'medium',
      }, session);
      duration = round(minutes, 1);
    }
    const next = newActivity(fields.activity_type, date, {
      ...fields, duration_minutes: duration,
      pace_per_unit: fields.activity_type === 'run' && fields.distance && duration ? round(duration / fields.distance, 2) : null,
    });
    const persisted = { ...next, id, created_at: str(existingRows[0].value.created_at) || nowISO().replace(/Z$/, '') };
    for (const existing of existingRows) {
      repo.write(tables.activities, persisted, existing);
    }
    return activityEntry(persisted);
  });
}

export function deleteActivity(repo: Repository, id: string) {
  repo.storage.transaction(() => {
    for (const entry of repo.select(tables.activities, { id, user_id: userId })) {
      const sessionId = str(entry.value.session_id);
      if (sessionId) {
        for (const session of repo.select(tables.sessions, { user_id: userId, session_id: sessionId })) repo.remove(tables.sessions, session);
      }
      repo.remove(tables.activities, entry);
    }
  });
}

export function activityLog(repo: Repository, start?: string, end?: string, type?: string, limit?: number) {
  if ((start === undefined) !== (end === undefined)) throw new ApiError(400, 'start_date and end_date must be provided together');
  if (start && end && start > end) throw new ApiError(400, 'start_date must be on or before end_date');
  const rows = repo.activities(start, end, type, limit ?? (start ? undefined : 50));
  const sessionIds = new Set(rows.filter(row => row.activity_type === 'lift' && row.session_id).map(row => str(row.session_id)));
  const sessions = repo.sessionsByIds(sessionIds);
  const names = new Map(repo.library().map(ex => [ex.id, ex.name]));
  return rows.map(row => {
    const entry = activityEntry(row);
    const session = entry.activity_type === 'lift' && entry.session_id ? sessions.get(str(entry.session_id)) : undefined;
    const date = datePart(session?.session_date);
    if (!session || (date && entry.date && date !== entry.date)) return entry;
    return {
      ...entry, completed_sets: records(session.completed_sets).map(set => {
        const name = names.get(str(set.exercise_id));
        return name ? { ...set, exercise_name: name } : set;
      }),
    };
  });
}

export function calendarMonth(repo: Repository, year: number, month: number) {
  const prefix = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const length = month === 2 ? leap ? 29 : 28 : [4, 6, 9, 11].includes(month) ? 30 : 31;
  const start = `${prefix}-01`;
  const byDate = new Map<string, Set<string>>();
  for (const row of repo.activities(start, `${prefix}-${length}`)) {
    const date = datePart(row.activity_date);
    const types = byDate.get(date) ?? new Set<string>();
    const type = str(row.activity_type);
    if (type) types.add(type);
    byDate.set(date, types);
  }
  return {
    year, month, days: Array.from({ length }, (_, index) => {
      const date = shiftDay(start, index);
      const activities = [...(byDate.get(date) ?? [])];
      return { date, activities, summary: activities.map(type => type.split('_').map(word => word[0].toUpperCase() + word.slice(1)).join(' ')).join(', ') };
    }),
  };
}

export function weeklySummary(repo: Repository, reference: string) {
  const [week_start, week_end] = weekBounds(reference);
  const activities = repo.activities(week_start, week_end);
  const sessions = repo.sessions(week_start, week_end);
  const exercises = new Map(repo.library().map(ex => [ex.id, ex]));
  const total: Record<string, number> = {};
  const counts: Record<string, number> = {};
  const breakdown = new Map<string, Map<string, { exercise_id: string; exercise_name: string; sets_logged: number }>>();
  for (const activity of activities) add(counts, str(activity.activity_type, 'unknown'), 1);
  for (const set of weeklySets(activities, sessions, week_start, week_end)) {
    const ex = exercises.get(str(set.exercise_id));
    if (!ex) continue;
    const group = planningGroup(ex);
    if (!group) continue;
    add(total, group, 1);
    const groupBreakdown = breakdown.get(group) ?? new Map();
    const row = groupBreakdown.get(ex.id) ?? { exercise_id: ex.id, exercise_name: ex.name, sets_logged: 0 };
    row.sets_logged += 1;
    groupBreakdown.set(ex.id, row);
    breakdown.set(group, groupBreakdown);
  }
  const targets = repo.profile().weekly_set_targets;
  return { week_start, week_end, total_sessions: activities.length, activity_counts: counts,
    muscle_groups: groups.map(muscle_group => {
      const sets_logged = total[muscle_group] ?? 0;
      const weekly_target = targets[muscle_group];
      return { muscle_group, sets_logged, weekly_target, is_below_target: sets_logged < weekly_target,
        exercise_set_breakdown: [...(breakdown.get(muscle_group)?.values() ?? [])].sort((a, b) =>
          b.sets_logged - a.sets_logged || cmp(a.exercise_name.toLowerCase(), b.exercise_name.toLowerCase())),
      };
    }),
  };
}
