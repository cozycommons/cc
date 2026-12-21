import { type ZodType } from 'zod';
import { acceptsDirectSql, directSqlInput, directSqlPath, type directSqlExecutor } from './direct-sql';
import { activityLog, calendarMonth, deleteActivity, finish, logMovement, updateActivity, weeklySummary } from './activity';
import { station } from './planning';
import { history, rank, selectable } from './ranking';
import { Repository, cmp, nowISO, tables, userId, type Exercise } from './repository';
import * as schemas from './schemas';
import { alternatives, budgets, preview, sessionExercise } from './session-preview';
import { json, migrationRequest, type WorkoutStorage } from './storage';

const ok = { status: 'ok' };

function detail(repo: Repository, exercise: Exercise) {
  const defaults = {
    equipment: '', pattern: '', primary: [], secondary: [], sets: [], reps: [], seeded_weight: {},
    rest_seconds: 90, min_time_per_set: 90, recovery_hours: 48, next_day_impact: {}, superset_with: [],
    substitutes: [], injury_risk: 'low', notes: '', cue: '', why: '',
  };
  const override = repo.overrides().get(exercise.id);
  return {
    id: exercise.id, name: exercise.name, superset_station: station(exercise),
    ...Object.fromEntries(Object.entries(defaults).map(([field, fallback]) => [field, exercise[field] ?? fallback])),
    favorite: Boolean(override?.favorite), user_sets: override?.default_sets ?? null,
    user_rep_range: override?.rep_range ?? null, user_working_weight: override?.working_weight ?? null,
    user_weight_unit: override?.weight_unit ?? null, user_rest_seconds: override?.rest_seconds ?? null,
    user_notes: override?.notes ?? null,
  };
}

function profileView(repo: Repository) {
  const { disabled_exercise_ids, working_time_per_set_seconds } = repo.profile();
  return { disabled_exercise_ids, working_time_per_set_seconds };
}

function settingsView(repo: Repository) {
  const { working_time_per_set_seconds, weekly_set_targets } = repo.profile();
  return { working_time_per_set_seconds, weekly_set_targets };
}

async function body<T>(request: Request, schema: ZodType<T>) {
  const raw = await request.text();
  let payload: unknown;
  if (raw) {
    try { payload = JSON.parse(raw); }
    catch {
      throw new schemas.ApiError(422, [{ type: 'json_invalid', loc: ['body', 0], msg: 'JSON decode error', input: {}, ctx: { error: 'Invalid JSON' } }]);
    }
  }
  return schemas.validated(schema, payload);
}

function missing() { return json({ detail: 'Not Found' }, 404); }
function methodNotAllowed(allow: string) {
  const response = json({ detail: 'Method Not Allowed' }, 405);
  response.headers.set('Allow', allow);
  return response;
}
const methods: Record<string, string> = {
  '/health': 'GET', '/bootstrap': 'GET', '/exercises': 'GET, POST', '/exercises/detail': 'GET',
  '/exercises/preferences': 'GET, PUT', '/exercises/ranked': 'GET', '/exercises/selectable': 'GET',
  '/profile': 'GET, PUT', '/profile/settings': 'GET, PUT', '/session/active': 'GET, PUT, DELETE',
  '/session/preview': 'POST', '/session/swap/alternatives': 'POST', '/session/swap/apply': 'POST',
  '/session/complete': 'POST', '/activity/log': 'GET', '/activity/muay-thai': 'POST',
  '/activity/run': 'POST', '/calendar/month': 'POST', '/calendar/weekly-summary': 'POST',
};

const legacyViewerReadPosts = new Set(['/calendar/month', '/calendar/weekly-summary', '/session/preview', '/session/swap/alternatives']);

function isLegacyViewerWrite(request: Request, relativePath: string) {
  if (request.headers.get('X-Commons-App-Role') !== 'viewer') return false;
  if (request.method === 'GET' || request.method === 'HEAD') return false;
  return !(request.method === 'POST' && legacyViewerReadPosts.has(relativePath));
}

export class WorkoutApp {
  private previews = new Map<string, ReturnType<typeof preview>>();
  private indexedHistory?: ReturnType<typeof history>;

  constructor(
    private readonly storage: WorkoutStorage,
    private readonly token?: string,
    private readonly now = Date.now,
    private readonly directSql?: ReturnType<typeof directSqlExecutor>,
  ) {}

  async fetch(request: Request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path.startsWith('/_admin/')) {
      const result = await migrationRequest(request, path, this.storage, this.token);
      if (request.method === 'POST' && result.ok) this.indexedHistory = undefined;
      return result;
    }
    const relative = path === '/health' ? path : path.replace(/^\/(?:api\/)?workout(?=\/)/, '');
    if (relative === path && path !== '/health') return missing();
    const repo = new Repository(this.storage);
    try {
      if (path === directSqlPath) {
        if (!this.directSql || !acceptsDirectSql(request)) return missing();
        if (request.method !== 'POST') return methodNotAllowed('POST');
        const input = await body(request, directSqlInput);
        if (request.headers.get('X-Commons-App-Role') === 'viewer' && input.mode === 'write') {
          throw new schemas.ApiError(403, 'Viewer access is read-only');
        }
        return json(await this.directSql(input, () => {
          this.indexedHistory = undefined;
          this.previews.clear();
        }));
      }
      if (isLegacyViewerWrite(request, relative)) {
        throw new schemas.ApiError(403, 'Viewer access is read-only');
      }
      return await this.workout(request, relative, url.searchParams, repo);
    } catch (error) {
      if (error instanceof schemas.ApiError) return json({ detail: error.detail }, error.status);
      console.error(JSON.stringify({ event: 'workout_request_failed', path: relative, error: error instanceof Error ? error.name : 'unknown' }));
      return json({ detail: 'Internal Server Error' }, 500);
    }
  }

  private async workout(request: Request, path: string, search: URLSearchParams, repo: Repository): Promise<Response> {
    const historyIndex = () => this.indexedHistory ??= history(repo.sessions());
    switch (`${request.method} ${path}`) {
      case 'GET /health': return json(ok);
      case 'GET /bootstrap': return json({
        ...ok,
        user_id: request.headers.get('X-Commons-App-User')?.toLowerCase() ?? null,
        active: repo.active(),
        settings: settingsView(repo),
      });
      case 'GET /exercises': return json(repo.library());
      case 'GET /exercises/detail': return json(repo.library().map(ex => detail(repo, ex)));
      case 'GET /exercises/selectable': return json(selectable(repo, historyIndex()));
      case 'GET /exercises/ranked': {
        const budget = search.get('time_budget');
        if (budget !== null && !Object.hasOwn(budgets, budget)) throw new schemas.ApiError(422, 'Unknown time budget');
        return json(rank(repo, historyIndex(), this.now(), undefined, budget === null ? undefined : budgets[budget]).ranked);
      }
      case 'POST /exercises': {
        const payload = await body(request, schemas.createExercise);
        const name = payload.name.trim();
        if (!name) throw new schemas.ApiError(400, 'Exercise name is required.');
        return json(detail(repo, repo.createExercise(name, {
          equipment: payload.equipment.trim(), pattern: payload.pattern.trim(),
          primary: payload.primary.map(m => m.trim()).filter(Boolean), secondary: payload.secondary.map(m => m.trim()).filter(Boolean),
          sets: [payload.sets], reps: payload.rep_range,
          seeded_weight: payload.working_weight === null ? {} : { value: payload.working_weight, unit: 'lb', note: 'User-added exercise' },
          rest_seconds: payload.rest_seconds, min_time_per_set: payload.rest_seconds + 60,
          fatigue_cost: 3, recovery_hours: payload.recovery_hours, next_day_impact: { run: 'none', muay_thai: 'none' },
          superset_with: [], substitutes: [], injury_risk: 'low', notes: payload.notes.trim(), cue: payload.cue.trim(), why: 'User-added exercise.',
        })), 201);
      }
      case 'GET /exercises/preferences': {
        const disabled = new Set(repo.profile().disabled_exercise_ids);
        const ids = new Set([...repo.library().map(ex => ex.id), ...disabled]);
        return json([...ids].sort(cmp).map(exercise_id => ({ exercise_id, is_enabled: !disabled.has(exercise_id) })));
      }
      case 'PUT /exercises/preferences': {
        const update = await body(request, schemas.preferences);
        const profile = repo.profile();
        const disabled = new Set(profile.disabled_exercise_ids);
        if (update.is_enabled) disabled.delete(update.exercise_id);
        else disabled.add(update.exercise_id);
        repo.saveProfile({ ...profile, disabled_exercise_ids: [...disabled].sort(cmp) });
        return json(update);
      }
      case 'GET /profile': return json(profileView(repo));
      case 'PUT /profile':
        repo.saveProfile(await body(request, schemas.profile));
        return json(profileView(repo));
      case 'GET /profile/settings': return json(settingsView(repo));
      case 'PUT /profile/settings': {
        const settings = await body(request, schemas.settings);
        repo.saveProfile({ ...repo.profile(), ...settings });
        return json(settingsView(repo));
      }
      case 'GET /session/active': return json(repo.active());
      case 'PUT /session/active': {
        const { session_id, session, progress, writer_id, revision } = await body(request, schemas.active);
        return this.storage.transaction(() => {
          if (repo.session(session_id)) throw new schemas.ApiError(409, 'This workout has already been completed.');
          const identity = { user_id: userId };
          const current = repo.select(tables.active, identity)[0];
          if (writer_id && current?.value.session_id === session_id && current.value.discarded_writer_id === writer_id) {
            return json(null);
          }
          if (writer_id && current?.value.writer_id === writer_id && revision !== undefined
            && typeof current.value.revision === 'number' && current.value.revision > revision) {
            return json(repo.active());
          }
          const updated_at = nowISO().replace(/Z$/, '');
          repo.write(tables.active, {
            ...identity, session_id, session_payload: session, progress_payload: progress, updated_at, deleted_at: null,
            writer_id: writer_id ?? null, revision: revision ?? null, discarded_writer_id: null,
          }, current);
          return json(repo.active() ?? { session_id, session, progress, updated_at });
        });
      }
      case 'DELETE /session/active': {
        const sessionId = search.get('session_id') ?? undefined;
        const writerId = search.get('writer_id');
        this.storage.transaction(() => {
          if (!sessionId || !writerId) {
            repo.clearActive(sessionId);
            return;
          }
          const identity = { user_id: userId };
          const current = repo.select(tables.active, identity)[0];
          if (!current || current.value.deleted_at || current.value.session_id === sessionId) {
            repo.write(tables.active, {
              ...identity, session_id: sessionId, deleted_at: nowISO(), discarded_writer_id: writerId,
            }, current);
          }
        });
        return json(ok);
      }
      case 'POST /session/complete': {
        const entry = finish(repo, await body(request, schemas.complete));
        this.indexedHistory = undefined;
        return json(entry);
      }
      case 'POST /session/preview': {
        const { time_budget, tomorrow_activities } = await body(request, schemas.preview);
        const result = preview(repo, historyIndex(), this.now(), time_budget, tomorrow_activities);
        this.previews.set(result.session_id, result);
        if (this.previews.size > 256) {
          const first = this.previews.keys().next();
          if (!first.done) this.previews.delete(first.value);
        }
        return json(result);
      }
      case 'POST /session/swap/alternatives': {
        const { session_id, exercise_id } = await body(request, schemas.alternatives);
        const existing = this.previews.get(session_id);
        if (!existing) throw new schemas.ApiError(404, 'Session preview not found — generate one first');
        return json({ alternatives: alternatives(repo, exercise_id, existing.blocks.flatMap(block => block.exercises.map(ex => ex.exercise_id))) });
      }
      case 'POST /session/swap/apply': {
        const { session_id, block_index, new_exercise_id, old_exercise_id } = await body(request, schemas.applySwap);
        const existing = this.previews.get(session_id);
        if (!existing) throw new schemas.ApiError(404, 'Session preview not found');
        const replacement = repo.library().find(ex => ex.id === new_exercise_id);
        if (!replacement) throw new schemas.ApiError(404, `Exercise ${new_exercise_id} not found`);
        const exercises = existing.blocks.find(block => block.block_index === block_index)?.exercises;
        const index = exercises?.findIndex(ex => ex.exercise_id === old_exercise_id);
        if (exercises && index !== undefined && index >= 0) {
          exercises[index] = sessionExercise(repo, replacement, repo.profile().working_time_per_set_seconds);
        }
        return json(existing);
      }
      case 'POST /activity/run': return json(logMovement(repo, 'run', await body(request, schemas.run)));
      case 'POST /activity/muay-thai': return json(logMovement(repo, 'muay_thai', await body(request, schemas.thai)));
      case 'GET /activity/log': {
        const query = schemas.validated(schemas.activityQuery, Object.fromEntries(search), 'query');
        return json(activityLog(repo, query.start_date, query.end_date, query.activity_type, query.limit));
      }
      case 'POST /calendar/month': {
        const { year, month } = await body(request, schemas.month);
        return json(calendarMonth(repo, year, month));
      }
      case 'POST /calendar/weekly-summary': {
        const { reference_date } = await body(request, schemas.week);
        return json(weeklySummary(repo, reference_date));
      }
    }
    const match = /^\/(exercises|activity)\/([^/]+)$/.exec(path);
    if (match) {
      const id = decodeURIComponent(match[2]);
      if (match[1] === 'exercises' && ['GET', 'PATCH'].includes(request.method)) {
        const updates = request.method === 'PATCH' ? await body(request, schemas.override) : undefined;
        const exercise = repo.library().find(ex => ex.id === id);
        if (!exercise) throw new schemas.ApiError(404, `Exercise '${id}' not found`);
        const fields = Object.fromEntries(Object.entries(updates ?? {}).filter(([, value]) => value != null));
        if (Object.keys(fields).length) repo.updateOverride(id, fields);
        return json(detail(repo, exercise));
      }
      if (match[1] === 'activity' && request.method === 'PATCH') {
        const entry = updateActivity(repo, id, await body(request, schemas.editActivity));
        this.indexedHistory = undefined;
        return json(entry);
      }
      if (match[1] === 'activity' && request.method === 'DELETE') {
        deleteActivity(repo, id);
        this.indexedHistory = undefined;
        return json(ok);
      }
    }
    const allowed = methods[path] ?? (match ? match[1] === 'exercises' ? 'GET, PATCH' : 'PATCH, DELETE' : undefined);
    return allowed ? methodNotAllowed(allowed) : missing();
  }
}
