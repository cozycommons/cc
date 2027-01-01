import { createHash, timingSafeEqual } from 'node:crypto';

export const workoutSchema = `CREATE TABLE IF NOT EXISTS workout_rows (
  table_name TEXT NOT NULL,
  row_key TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY(table_name, row_key)
)`;


export const workoutIndexes = [
  "CREATE INDEX IF NOT EXISTS workout_rows_owner_created ON workout_rows(table_name, json_extract(payload, '$.user_id'), json_extract(payload, '$.created_at'))",
  "CREATE INDEX IF NOT EXISTS workout_rows_owner_session ON workout_rows(table_name, json_extract(payload, '$.user_id'), json_extract(payload, '$.session_id'))",
  "CREATE INDEX IF NOT EXISTS workout_rows_owner_activity_date ON workout_rows(table_name, json_extract(payload, '$.user_id'), json_extract(payload, '$.activity_date'))",
  "CREATE INDEX IF NOT EXISTS workout_rows_owner_session_date ON workout_rows(table_name, json_extract(payload, '$.user_id'), json_extract(payload, '$.session_date'))",
];

export interface WorkoutRow {
  table_name: string;
  row_key: string;
  payload: string;
}

export type Data = Record<string, unknown>;

function isObject(value: unknown): value is Data {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function object(value: unknown): Data | undefined {
  return isObject(value) ? value : undefined;
}

function importRow(value: unknown): WorkoutRow | undefined {
  const row = object(value);
  if (!row) return;
  const { table_name, row_key, payload } = row;
  if (typeof table_name !== 'string' || typeof row_key !== 'string' || typeof payload !== 'string') return;
  if (!object(JSON.parse(payload))) return;
  return { table_name, row_key, payload };
}

export interface WorkoutStorage {
  query<T extends Record<string, string | number | null>>(statement: string, ...bindings: (string | number | null)[]): T[];
  transaction<T>(callback: () => T extends PromiseLike<unknown> ? never : T): T;
}

export function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

export function hasMigrationToken(request: Request, token?: string) {
  if (!token) return false;
  const authorization = request.headers.get('Authorization') ?? '';
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(authorization), digest(`Bearer ${token}`));
}

export async function migrationRequest(request: Request, path: string, storage: WorkoutStorage, token?: string) {
  if (!hasMigrationToken(request, token)) {
    return json({ detail: 'Not Found' }, 404);
  }
  if (request.method === 'GET' && path === '/_admin/export') {
    return json(storage.query('SELECT table_name, row_key, payload FROM workout_rows ORDER BY rowid'));
  }
  if (request.method !== 'POST' || path !== '/_admin/import') return json({ detail: 'Not Found' }, 404);

  let rows: WorkoutRow[];
  try {
    const body: unknown = await request.json();
    if (!Array.isArray(body) || body.length > 200) throw new Error();
    rows = body.map(value => {
      const row = importRow(value);
      if (!row) throw new Error();
      return row;
    });
  } catch {
    return json({ detail: 'Expected up to 200 rows with table_name, row_key and a JSON object payload string' }, 422);
  }

  return storage.transaction(() => {
    const counts = new Map<string, number>();
    for (const row of rows) {
      storage.query('INSERT OR REPLACE INTO workout_rows VALUES (?, ?, ?)', row.table_name, row.row_key, row.payload);
      counts.set(row.table_name, (counts.get(row.table_name) ?? 0) + 1);
    }
    const totals = storage.query<{ table_name: string; count: number }>(
      'SELECT table_name, COUNT(*) AS count FROM workout_rows GROUP BY table_name',
    );
    return json({
      imported: rows.length,
      tables: Object.fromEntries(counts),
      totals: Object.fromEntries(totals.map(({ table_name, count }) => [table_name, count])),
    });
  });
}
