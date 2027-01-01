import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';
import { WorkoutApp } from '../src/app';
import { object } from '../src/storage';
import { harness } from './harness';

const backup = process.env.WORKOUT_BACKUP_PATH ?? join(homedir(), 'jason-health-backup', 'workout.sqlite3');
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item)).join(',') + '}';
  }
  return JSON.stringify(value);
}

test.skipIf(!existsSync(backup))('production export round-trips exactly and the read routes match FastAPI', async () => {
  const file = pathToFileURL(backup);
  file.searchParams.set('immutable', '1');
  using source = new DatabaseSync(file, { readOnly: true });
  const rows = source.prepare('SELECT table_name, row_key, payload FROM workout_rows ORDER BY rowid').all();
  expect(rows).toHaveLength(951);
  const app = harness();
  try {
    expect((await app.request('/_admin/export', 'GET', undefined, 'wrong-token')).status).toBe(404);
    for (let replay = 0; replay < 2; replay++) {
      for (let offset = 0; offset < rows.length; offset += 100) {
        const batch = rows.slice(offset, offset + 100);
        const result = await app.request('/_admin/import', 'POST', batch);
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({ imported: batch.length });
      }
    }
    const exported = await app.request('/_admin/export');
    expect(await exported.json()).toEqual(rows.map(row => ({ ...row })));
    for (const [method, path, body, expected] of cases) {
      const call = () => new Request('https://workout.test/api/workout' + path, {
        method, headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const handler = new WorkoutApp(app.storage, undefined, () => Date.parse('2026-12-04T18:00:00Z'));
      const cpu = process.threadCpuUsage();
      const response = await handler.fetch(call());
      const duration = process.threadCpuUsage(cpu);
      if (/ranked|preview|calendar\/month/.test(path)) {
        const warm = process.threadCpuUsage();
        const repeated = await handler.fetch(call());
        const warmDuration = process.threadCpuUsage(warm);
        expect(repeated.status).toBe(200);
        const ms = ({ user, system }: NodeJS.CpuUsage) => ((user + system) / 1000).toFixed(2);
        console.info(`${path}: ${ms(duration)} ms cold, ${ms(warmDuration)} ms warm (local CPU)`);
      }
      expect(response.status, path).toBe(200);
      const payload = await response.json();
      if (path === '/session/preview') {
        const preview = object(payload);
        expect(preview?.session_id).toMatch(/^[a-f0-9]{12}$/);
        if (preview) delete preview.session_id;
      }
      expect(createHash('sha256').update(canonical(payload)).digest('hex'), path).toBe(expected);
    }
  } finally {
    app.close();
  }
});

const cases: [string, string, unknown, string][] = [
  ['GET', '/exercises', undefined, 'cecf25f46b31388fd113480d1dc9e4731aae9316f7712e6b522d269df9a1cd0a'],
  ['GET', '/exercises/detail', undefined, 'd13066596273acead62d3e95f56086efc76e1af89f39eff201ee4ae99e1dbac4'],
  ['GET', '/exercises/selectable', undefined, '5811f2d51774a96d58780d4f7b1db8741a0f403daed7e1561de0df1146749539'],
  ['GET', '/exercises/ranked?time_budget=low', undefined, '83264f02d893f6e208fec78b4cff639660f2eb7fd454cde3c4a2380af72eba00'],
  ['GET', '/activity/log?limit=7', undefined, '94e350c9067d670d5a44520a0fe577bb390fdde14b1a46b87e0a7f90de0a7c69'],
  ['POST', '/calendar/month', { year: 2026, month: 11 }, '01a46f2d183708b8c14f76b0eaad51b551a91e638209e6528b732532e9943a57'],
  ['POST', '/calendar/weekly-summary', { reference_date: '2026-11-18' }, 'dd52315b3c0bf25fa79b29a29496e056dd5e90533244f92b195bdf06dfee0926'],
  ['GET', '/profile', undefined, '1b184eeda58b19788b579005734513cb7fe9bd7c3fc4f8466958e1215d84220a'],
  ['GET', '/profile/settings', undefined, 'e5d7430e163b3c99fefdcd99d76bed560c7a9542114d9202a3ba9f398c54a41b'],
  ['GET', '/session/active', undefined, '9bd6ae35bd88037122c2f1ae1f2aafa59ca969b42d6a63eb3fa089d871c38285'],
  ['POST', '/session/preview', {}, 'ae042be6da73214d0245db05fbf1a9043e5c1752defcf21219f1e6e699c53f39'],
];
