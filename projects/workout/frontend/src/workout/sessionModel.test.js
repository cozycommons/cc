import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGeneratedPreviewSessionFromRankedExercises as build } from './sessionModel.js';

const row = (id, ordering, rank, partners = []) => ({
  id, name: id, ordering, rank, superset_with: partners, total_time_seconds: 60,
});

test('session categories take precedence over coverage rank and cross-category supersets', () => {
  const rows = [
    row('core', 5, 1), row('leg_curl', 4, 2, ['squat']),
    row('shrug', 3, 3), row('squat', 2, 4, ['leg_curl']),
    row('bench', 1, 5, ['shrug']),
  ];
  const result = build(rows);
  assert.deepEqual(result.blocks.map(b => b.exerciseId), ['bench', 'squat', 'shrug', 'leg_curl', 'core']);
  assert.ok(result.blocks.every(b => !b.supersetPairId));
});

test('leg isolation at different machines stays separate after upper isolation', () => {
  const result = build([
    row('leg_curl', 4, 1, ['leg_extension']),
    row('leg_extension', 4, 2, ['leg_curl']),
    row('shrug', 3, 3),
  ]);
  assert.deepEqual(result.blocks.map(b => b.exerciseId), ['shrug', 'leg_curl', 'leg_extension']);
  assert.ok(result.blocks.every(b => !b.supersetPairId));
});

test('time budget still selects by coverage rank before ordering the chosen exercises', () => {
  const rows = [row('leg_curl', 4, 1), row('shrug', 3, 2), row('bench', 1, 3)]
    .map(r => ({ ...r, total_time_seconds: 900 }));
  const result = build(rows, 'low');
  assert.deepEqual(result.blocks.map(b => b.exerciseId), ['shrug', 'leg_curl']);
});


test('new exercises default to three sets; explicit extra sets remain possible', async () => {
  const { normalizeBackendExercise } = await import('./libraryAdapter.js');
  const { createCanonicalExercise } = await import('./sessionModel.js');
  assert.equal(normalizeBackendExercise({ sets: [3, 4] }).defaultSets, 3);
  assert.equal(normalizeBackendExercise({ sets: [3, 4], user_sets: 4 }).defaultSets, 4);
  assert.equal(createCanonicalExercise({ id: 'curl' }).targetSets, 3);
  assert.equal(createCanonicalExercise({ id: 'curl', targetSets: 4 }).targetSets, 4);
});


test('automatic supersets require a shared physical area', () => {
  const pairs = [
    ['Barbell','Bodyweight',false],
    ['Dumbbell','Dumbbell',true],
    ['Cable','Cable',true],
    ['Machine','Machine',false],
    ['Dumbbell','Cable',false],
  ];
  for (const [a,b,expected] of pairs) {
    const result = build([
      {...row('bench',1,1,['pullup']),equipment:a},
      {...row('pullup',1,2,['bench']),equipment:b},
    ]);
    assert.equal(Boolean(result.blocks[0].supersetPairId),expected,`${a}/${b}`);
  }
});

test('explicit station overrides survive repeated normalization', () => {
  const result = build([
    {...row('a',1,1,['b']),equipment:'Dumbbell',superset_station:'none'},
    {...row('b',1,2,['a']),equipment:'Dumbbell'},
  ]);
  assert.ok(result.blocks.every(b => !b.supersetPairId));
  const shared = build([
    {...row('a',4,1,['b']),equipment:'Machine',superset_station:'shared-station'},
    {...row('b',4,2,['a']),equipment:'Machine',superset_station:'shared-station'},
  ]);
  assert.ok(shared.blocks[0].supersetPairId);
});
