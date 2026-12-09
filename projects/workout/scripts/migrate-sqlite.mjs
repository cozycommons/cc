import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { statSync } from 'node:fs';
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';

const { positionals, values: { user } } = parseArgs({
  options: { user: { type: 'string' } },
  allowPositionals: true,
});
const [filename, destination] = positionals;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const token = process.env.MIGRATION_TOKEN;
if (positionals.length !== 2 || !filename || !destination || !token || !user || !uuid.test(user)) {
  throw new Error('Usage: MIGRATION_TOKEN=… npm run migrate:sqlite -- /path/to/workout.sqlite3 https://worker.example --user <uuid>');
}

const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Migration-User': user };
async function api(path, body) {
  const response = await fetch(new URL(path, destination), {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    redirect: 'error',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  return response.json();
}

const source = pathToFileURL(filename);
const wal = statSync(filename + '-wal', { throwIfNoEntry: false });
if (wal?.size) throw new Error('Use a consistent SQLite backup with its WAL checkpointed.');
source.searchParams.set('immutable', '1');
const db = new DatabaseSync(source, { readOnly: true });
try {
  const counts = new Map();
  let batch = [];
  let bytes = 0;
  async function upload() {
    if (!batch.length) return;
    const result = await api('/_admin/import', batch);
    assert.equal(result.imported, batch.length, 'Batch row count differs');
    batch = [];
    bytes = 0;
  }
  for (const row of db.prepare('SELECT table_name, row_key, payload FROM workout_rows ORDER BY rowid').iterate()) {
    const size = Buffer.byteLength(JSON.stringify(row));
    if (batch.length >= 100 || bytes + size > 1_000_000) await upload();
    batch.push(row);
    bytes += size;
    counts.set(row.table_name, (counts.get(row.table_name) ?? 0) + 1);
  }
  await upload();
  const exported = await api('/_admin/export');
  const actual = new Map();
  const lookup = db.prepare('SELECT payload FROM workout_rows WHERE table_name = ? AND row_key = ?');
  for (const { table_name, row_key, payload } of exported) {
    if (lookup.get(table_name, row_key)?.payload !== payload) {
      throw new Error(`Destination differs from source in table ${table_name}`);
    }
    actual.set(table_name, (actual.get(table_name) ?? 0) + 1);
  }
  assert.deepEqual(actual, counts, 'Destination table counts differ from source');
  console.log(JSON.stringify(Object.fromEntries(actual), null, 2));
} finally {
  db.close();
}
