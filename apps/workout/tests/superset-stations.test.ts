import { expect, test } from 'vitest';
import { station } from '../src/planning';
import { harness } from './harness';

test.each([
  ['Cable','Cables',true], ['Dumbbells','Dumbbell',true], ['Cable','Dumbbells',false],
  ['Machine','Machine',false], ['Barbell','Barbell',false], ['Bodyweight','Bodyweight',false],
])('%s and %s require a known shared station', (left, right, expected) => {
  const affiliation = station({ equipment: left });
  expect(Boolean(affiliation && affiliation === station({ equipment: right }))).toBe(expected);
});

test('explicit stations identify compatible machines and can disable inferred pairing', () => {
  expect(station({ equipment: 'Machine', superset_station: ' Lat Tower ' })).toBe('lat tower');
  expect(station({ equipment: 'Cable', superset_station: 'none' })).toBe('');
});

test('preview respects excluded lifts and handles swap lookup', async () => {
  const app = harness();
  try {
    for (const exercise_id of ['bench_barbell', 'pullup']) {
      const result = await app.request('/workout/exercises/preferences', 'PUT', { exercise_id, is_enabled: false });
      expect(result.status).toBe(200);
    }
    const result = await app.request('/workout/session/preview', 'POST', {});
    expect(result.status).toBe(200);
    const preview = await result.json();
    expect(JSON.stringify(preview)).not.toMatch(/"(bench_barbell|pullup)"/);
    expect((await app.request('/workout/session/swap/alternatives', 'POST', { session_id: 'unknown', block_index: 0, exercise_id: 'pullup' })).status).toBe(404);
  } finally { app.close(); }
});
