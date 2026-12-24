import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { SetRow } from '../src/workout/components/ExerciseBlock.jsx';
import { useActiveWorkout } from '../src/workout/hooks/useActiveWorkout.js';
import { formatClock, formatCountdownClock } from '../src/workout/hooks/useExerciseTimers.js';
import { INTER_EXERCISE_REST_SECONDS, WORKOUT_STATE } from '../src/workout/constants.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const entry = { id: 's1', setNumber: 1, actualWeight: 50, actualReps: 8, completed: false };
const surface = { setPointerCapture() {}, hasPointerCapture() { return false; } };
function pointer(target, type, x, y = 10) {
  return { target, currentTarget: surface, pointerType: 'touch', pointerId: 1, isPrimary: true,
    type, clientX: x, clientY: y, preventDefault() {} };
}

test('left swipe starting on a numeric input reveals Delete; tapping still edits', async () => {
  let deleted, updated;
  let tree;
  await act(() => { tree = TestRenderer.create(<SetRow entry={entry} exerciseId="curl"
    onUpdate={(...args) => { updated = args; }} onDelete={(...args) => { deleted = args; }} />); });
  const row = () => tree.root.findByProps({ role: 'group' });
  const weightInput = () => tree.root.findByProps({ 'aria-label': 'Weight for set 1' });
  await act(() => weightInput().props.onChange({ target: { value: '55' } }));
  await act(() => weightInput().props.onBlur());
  assert.deepEqual(updated, ['curl', 's1', 'actualWeight', 55]);
  const input = { closest: () => null };
  await act(() => row().props.onPointerDown(pointer(input, 'pointerdown', 200)));
  await act(() => row().props.onPointerMove(pointer(input, 'pointermove', 130)));
  await act(() => row().props.onPointerUp(pointer(input, 'pointerup', 130)));
  const button = tree.root.findByProps({ 'aria-label': 'Delete set 1' });
  assert.equal(button.props['aria-hidden'], false);
  await act(() => button.props.onClick());
  assert.deepEqual(deleted, ['curl', 's1']);
  await act(() => tree.unmount());
});

test('vertical scrolling and cancelled swipes do not expose Delete', async () => {
  let tree;
  await act(() => { tree = TestRenderer.create(<SetRow entry={entry} exerciseId="curl" onDelete={() => {}} />); });
  const row = () => tree.root.findByProps({ role: 'group' });
  const target = { closest: () => null };
  await act(() => row().props.onPointerDown(pointer(target, 'pointerdown', 200)));
  await act(() => row().props.onPointerMove(pointer(target, 'pointermove', 195, 80)));
  await act(() => row().props.onPointerUp(pointer(target, 'pointerup', 195, 80)));
  assert.equal(row().props.style.transform, 'translateX(0px)');
  await act(() => row().props.onPointerDown(pointer(target, 'pointerdown', 200)));
  await act(() => row().props.onPointerMove(pointer(target, 'pointermove', 130)));
  await act(() => row().props.onPointerCancel(pointer(target, 'pointercancel', 130)));
  assert.equal(row().props.style.transform, 'translateX(0px)');
  const button = tree.root.findByProps({ 'aria-label': 'Delete set 1' });
  assert.equal(button.props.tabIndex, -1);
  await act(() => tree.unmount());
});

test('keyboard reveal and Escape work without intercepting number-input arrows', async () => {
  let tree;
  await act(() => { tree = TestRenderer.create(<SetRow entry={entry} exerciseId="curl" onDelete={() => {}} />); });
  const row = () => tree.root.findByProps({ role: 'group' });
  await act(() => row().props.onKeyDown({ target: surface, currentTarget: surface, key: 'ArrowLeft', preventDefault() {} }));
  assert.equal(row().props.style.transform, 'translateX(-76px)');
  await act(() => row().props.onKeyDown({ target: surface, currentTarget: surface, key: 'Escape' }));
  assert.equal(row().props.style.transform, 'translateX(0px)');
  await act(() => row().props.onKeyDown({ target: {}, currentTarget: surface, key: 'ArrowLeft' }));
  assert.equal(row().props.style.transform, 'translateX(0px)');
  await act(() => tree.unmount());
});

const session = {
  id: 'test-session',
  groups: [{ id: 'g', kind: 'single', exercises: [{
    id: 'curl', name: 'Curl', targetSets: 3, targetReps: 8, targetWeight: 50, restSeconds: 90,
  }] }],
};
async function mountTimedWorkout(t, value) {
  const previousWindow = globalThis.window;
  const window = new EventTarget();
  globalThis.window = window;

  let current;
  const onProgress = t.mock.fn();
  const onRestComplete = t.mock.fn();
  function Harness() {
    current = useActiveWorkout(value, { onProgress, onRestComplete });
    return null;
  }

  let tree;
  t.after(async () => {
    try {
      if (tree) await act(() => tree.unmount());
    } finally {
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
    }
  });
  await act(() => { tree = TestRenderer.create(<Harness />); });
  return { get current() { return current; }, onProgress, onRestComplete, window };
}

test('returning after a backgrounded rest starts both clocks at the rest deadline without a late cue', async (t) => {
  const start = Date.parse('2026-01-01T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const first = session.groups[0].exercises[0];
  const value = {
    ...session,
    groups: [
      { id: 'first', kind: 'single', exercises: [{ ...first, targetSets: 1 }] },
      { id: 'second', kind: 'single', exercises: [{ ...first, id: 'row', name: 'Row' }] },
    ],
  };
  const workout = await mountTimedWorkout(t, value);
  await act(() => workout.current.markSetDone('curl'));

  const deadline = start + first.restSeconds * 1000;
  t.mock.timers.setTime(deadline + 120_000);
  await act(() => {
    workout.window.dispatchEvent(new Event('pageshow'));
    workout.window.dispatchEvent(new Event('focus'));
  });

  const expected = new Date(deadline).toISOString();
  assert.equal(workout.current.activeExerciseId, 'row');
  assert.equal(workout.current.groupIndex, 1);
  assert.equal(workout.current.round, 1);
  assert.equal(workout.current.restStartedAt, null);
  const transition = workout.onProgress.mock.calls.find(({ arguments: [snapshot] }) =>
    snapshot.groupIndex === 1 && snapshot.state === WORKOUT_STATE.DOING_A1);
  assert.equal(transition.arguments[0].exerciseStartedAt.row, expected);
  assert.equal(transition.arguments[0].liftStartedAt['row:1'], expected);
  assert.equal(workout.onRestComplete.mock.callCount(), 0);
});

test('natural superset rest expiry starts the partner and plays one cue', async (t) => {
  const start = Date.parse('2026-01-01T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const first = session.groups[0].exercises[0];
  const workout = await mountTimedWorkout(t, {
    ...session,
    groups: [{
      id: 'pair', kind: 'superset', exercises: [first, { ...first, id: 'row', name: 'Row' }],
    }],
  });
  await act(() => workout.current.markSetDone('curl'));
  const durationMs = INTER_EXERCISE_REST_SECONDS * 1000;
  await act(() => {
    t.mock.timers.tick(durationMs);
    workout.window.dispatchEvent(new Event('pageshow'));
  });

  const expected = new Date(start + durationMs).toISOString();
  assert.equal(workout.current.state, WORKOUT_STATE.DOING_A2);
  assert.equal(workout.current.exerciseStartedAt.row, expected);
  assert.equal(workout.current.liftStartedAt['row:1'], expected);
  assert.equal(workout.onRestComplete.mock.callCount(), 1);
});

test('returning after the final rest records the scheduled rest deadline as finishedAt', async (t) => {
  const start = Date.parse('2026-01-01T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const first = session.groups[0].exercises[0];
  const workout = await mountTimedWorkout(t, {
    ...session,
    groups: [{ id: 'only', kind: 'single', exercises: [{ ...first, targetSets: 1 }] }],
  });
  await act(() => workout.current.markSetDone('curl'));

  const deadline = start + first.restSeconds * 1000;
  t.mock.timers.setTime(deadline + 3_600_000);
  await act(() => {
    workout.window.dispatchEvent(new Event('pageshow'));
  });

  assert.equal(workout.current.finished, true);
  assert.equal(workout.current.finishedAt, new Date(deadline).toISOString());
  assert.equal(workout.onRestComplete.mock.callCount(), 0);
});

test('two rests started in the same millisecond both advance cleanly', async (t) => {
  const start = Date.parse('2026-01-01T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const workout = await mountTimedWorkout(t, session);

  await act(() => workout.current.markSetDone('curl'));
  await act(() => workout.current.endRest());
  await act(() => workout.current.markSetDone('curl'));
  assert.equal(workout.current.state, WORKOUT_STATE.BETWEEN_ROUND_REST);

  await act(() => {
    t.mock.timers.tick(session.groups[0].exercises[0].restSeconds * 1000);
  });
  assert.equal(workout.current.state, WORKOUT_STATE.DOING_A1);
  assert.equal(workout.current.round, 3);
});

test('uneven superset uses full round rest once partner has no pending sets', async (t) => {
  const start = Date.parse('2026-01-01T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const first = session.groups[0].exercises[0];
  const workout = await mountTimedWorkout(t, {
    ...session,
    groups: [{
      id: 'pair',
      kind: 'superset',
      exercises: [
        { ...first, targetSets: 3, restSeconds: 90 },
        { ...first, id: 'row', name: 'Row', targetSets: 1, restSeconds: 90 },
      ],
    }],
  });

  await act(() => workout.current.markSetDone('curl'));
  assert.equal(workout.current.state, WORKOUT_STATE.INTER_EXERCISE_REST);
  await act(() => workout.current.endRest());
  await act(() => workout.current.markSetDone('row'));
  assert.equal(workout.current.state, WORKOUT_STATE.BETWEEN_ROUND_REST);
  await act(() => workout.current.endRest());

  await act(() => workout.current.markSetDone('curl'));
  assert.equal(workout.current.state, WORKOUT_STATE.BETWEEN_ROUND_REST);
  assert.equal(workout.current.restDuration, 90);
});

test('manual End rest starts the next set immediately and blocks a pending timeout', async (t) => {
  const start = Date.parse('2026-01-01T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const workout = await mountTimedWorkout(t, session);
  await act(() => workout.current.markSetDone('curl'));
  await act(() => {
    t.mock.timers.tick(12_000);
    workout.current.endRest();
    t.mock.timers.tick(78_000);
  });

  assert.equal(workout.current.state, WORKOUT_STATE.DOING_A1);
  assert.equal(workout.current.round, 2);
  assert.equal(workout.current.restStartedAt, null);
  assert.equal(workout.current.liftStartedAt['curl:2'], new Date(start + 12_000).toISOString());
  assert.equal(workout.current.exerciseStartedAt.curl, new Date(start).toISOString());
  assert.equal(workout.onRestComplete.mock.callCount(), 0);
});

test('restoring an untouched workout seeds both clocks from its original start', async (t) => {
  const startedAt = '2026-01-01T10:00:00.000Z';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(startedAt) + 60_000 });
  const workout = await mountTimedWorkout(t, { ...session, resumeProgress: { startedAt } });
  const [firstProgress] = workout.onProgress.mock.calls[0].arguments;
  assert.equal(firstProgress.exerciseStartedAt.curl, startedAt);
  assert.equal(firstProgress.liftStartedAt['curl:1'], startedAt);
});

test('moving an exercise ahead of the active one clears abandoned timers so returning later starts fresh', async (t) => {
  const start = Date.parse('2026-01-01T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const base = session.groups[0].exercises[0];
  const workout = await mountTimedWorkout(t, {
    ...session,
    groups: [
      { id: 'g1', kind: 'single', exercises: [{ ...base, id: 'bench', name: 'Bench', targetSets: 1, restSeconds: 90 }] },
      { id: 'g2', kind: 'single', exercises: [{ ...base, id: 'row', name: 'Row', targetSets: 1, restSeconds: 60 }] },
      { id: 'g3', kind: 'single', exercises: [{ ...base, id: 'curl', name: 'Curl', targetSets: 1, restSeconds: 60 }] },
    ],
  });
  assert.equal(workout.current.liftStartedAt['bench:1'], new Date(start).toISOString());

  // Move Row ahead of Bench after 2 minutes without completing Bench.
  t.mock.timers.setTime(start + 120_000);
  await act(() => workout.current.moveGroup(1, -1));
  assert.equal(workout.current.activeExerciseId, 'row');
  assert.equal(workout.current.groupIndex, 0);
  assert.equal(workout.current.exerciseStartedAt.bench, undefined);
  assert.equal(workout.current.liftStartedAt['bench:1'], undefined);
  assert.equal(workout.current.exerciseStartedAt.row, new Date(start + 120_000).toISOString());
  assert.equal(workout.current.liftStartedAt['row:1'], new Date(start + 120_000).toISOString());

  // Complete Row 5 minutes later and finish its 60s rest -> Bench should start at rest deadline, not 10:00.
  t.mock.timers.setTime(start + 420_000);
  await act(() => workout.current.markSetDone('row'));
  await act(() => t.mock.timers.tick(60_000));
  const benchStart = new Date(start + 480_000).toISOString();
  assert.equal(workout.current.activeExerciseId, 'bench');
  assert.equal(workout.current.groupIndex, 1);
  assert.equal(workout.current.exerciseStartedAt.bench, benchStart);
  assert.equal(workout.current.liftStartedAt['bench:1'], benchStart);

  // Mid-workout (groupIndex = 1): move Curl ahead of Bench after 1 minute -> switches focus to Curl and clears Bench.
  t.mock.timers.setTime(start + 540_000);
  await act(() => workout.current.moveGroup(2, -1));
  const curlStart = new Date(start + 540_000).toISOString();
  assert.equal(workout.current.activeExerciseId, 'curl');
  assert.equal(workout.current.groupIndex, 1);
  assert.equal(workout.current.exerciseStartedAt.bench, undefined);
  assert.equal(workout.current.liftStartedAt['bench:1'], undefined);
  assert.equal(workout.current.exerciseStartedAt.curl, curlStart);
  assert.equal(workout.current.liftStartedAt['curl:1'], curlStart);
});

test('reordering exercises during rest preserves the running rest timer and rest duration', async (t) => {
  const start = Date.parse('2026-01-01T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const base = session.groups[0].exercises[0];
  const workout = await mountTimedWorkout(t, {
    ...session,
    groups: [
      { id: 'g1', kind: 'single', exercises: [{ ...base, id: 'bench', name: 'Bench', targetSets: 2, restSeconds: 120 }] },
      { id: 'g2', kind: 'single', exercises: [{ ...base, id: 'row', name: 'Row', targetSets: 2, restSeconds: 60 }] },
      { id: 'g3', kind: 'single', exercises: [{ ...base, id: 'curl', name: 'Curl', targetSets: 2, restSeconds: 60 }] },
    ],
  });

  await act(() => workout.current.markSetDone('bench'));
  const restStart = workout.current.restStartedAt;
  assert.equal(workout.current.state, WORKOUT_STATE.BETWEEN_ROUND_REST);
  assert.equal(workout.current.restDuration, 120);

  // Swap slot 0 and slot 1 while resting on Bench -> rest timer, duration, and resting group stay intact.
  t.mock.timers.setTime(start + 30_000);
  await act(() => workout.current.moveGroup(1, -1));
  assert.equal(workout.current.state, WORKOUT_STATE.BETWEEN_ROUND_REST);
  assert.equal(workout.current.restStartedAt, restStart);
  assert.equal(workout.current.restDuration, 120);
  assert.equal(workout.current.groupIndex, 1);
  assert.equal(workout.current.activeExerciseId, 'bench');

  // Remaining 90s elapse -> Bench set 2 starts at exact 120s deadline.
  await act(() => t.mock.timers.tick(90_000));
  const expected = new Date(start + 120_000).toISOString();
  assert.equal(workout.current.state, WORKOUT_STATE.DOING_A1);
  assert.equal(workout.current.activeExerciseId, 'bench');
  assert.equal(workout.current.round, 2);
  assert.equal(workout.current.liftStartedAt['bench:2'], expected);
});

test('reordering unrelated groups or moving the active group up preserves active focus and timer', async (t) => {
  const start = Date.parse('2026-01-01T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const base = session.groups[0].exercises[0];
  const workout = await mountTimedWorkout(t, {
    ...session,
    groups: [
      { id: 'g1', kind: 'single', exercises: [{ ...base, id: 'bench', name: 'Bench', targetSets: 2 }] },
      { id: 'g2', kind: 'single', exercises: [{ ...base, id: 'row', name: 'Row', targetSets: 2 }] },
      { id: 'g3', kind: 'single', exercises: [{ ...base, id: 'curl', name: 'Curl', targetSets: 2 }] },
    ],
    resumeProgress: {
      groupIndex: 2,
      round: 1,
      state: WORKOUT_STATE.DOING_A1,
      startedAt: new Date(start).toISOString(),
      exerciseStartedAt: { curl: new Date(start).toISOString() },
      liftStartedAt: { 'curl:1': new Date(start).toISOString() },
    },
  });

  // Swapping groups 0 and 1 does not hijack active group 2 (Curl) or reset its timer.
  t.mock.timers.setTime(start + 45_000);
  await act(() => workout.current.moveGroup(1, -1));
  assert.equal(workout.current.groupIndex, 2);
  assert.equal(workout.current.activeExerciseId, 'curl');
  assert.equal(workout.current.liftStartedAt['curl:1'], new Date(start).toISOString());

  // Moving active group 2 (Curl) up to index 1 keeps Curl active and preserves its timer.
  t.mock.timers.setTime(start + 60_000);
  await act(() => workout.current.moveGroup(2, -1));
  assert.equal(workout.current.groupIndex, 1);
  assert.equal(workout.current.activeExerciseId, 'curl');
  assert.equal(workout.current.liftStartedAt['curl:1'], new Date(start).toISOString());
});

test('skipping ahead via Done or deleting and re-adding an exercise clears stale start timestamps', async (t) => {
  const start = Date.parse('2026-01-01T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const base = session.groups[0].exercises[0];
  const workout = await mountTimedWorkout(t, {
    ...session,
    groups: [
      { id: 'g1', kind: 'single', exercises: [{ ...base, id: 'bench', name: 'Bench', targetSets: 1, restSeconds: 60 }] },
      { id: 'g2', kind: 'single', exercises: [{ ...base, id: 'row', name: 'Row', targetSets: 1, restSeconds: 60 }] },
    ],
  });
  assert.equal(workout.current.liftStartedAt['bench:1'], new Date(start).toISOString());

  // Skip Bench and mark Row done 3 minutes later -> Bench's abandoned timestamps are cleared.
  t.mock.timers.setTime(start + 180_000);
  await act(() => workout.current.markSetDone('row'));
  assert.equal(workout.current.exerciseStartedAt.bench, undefined);
  assert.equal(workout.current.liftStartedAt['bench:1'], undefined);

  // Rest ends -> Bench starts fresh at 10:04, not 10:00.
  await act(() => t.mock.timers.tick(60_000));
  assert.equal(workout.current.activeExerciseId, 'bench');
  assert.equal(workout.current.liftStartedAt['bench:1'], new Date(start + 240_000).toISOString());

  // Delete Bench and re-add it 5 minutes later -> starts fresh, not from 10:04.
  t.mock.timers.setTime(start + 300_000);
  await act(() => workout.current.deleteGroup(0));
  assert.equal(workout.current.exerciseStartedAt.bench, undefined);
  assert.equal(workout.current.liftStartedAt['bench:1'], undefined);
  t.mock.timers.setTime(start + 540_000);
  await act(() => workout.current.addExercise({ ...base, id: 'bench', name: 'Bench', targetSets: 1 }));
  assert.equal(workout.current.liftStartedAt['bench:1'], undefined);
});

test('countdowns round up while elapsed clocks round down', () => {
  assert.equal(formatCountdownClock(90), '1:30');
  assert.equal(formatCountdownClock(89.1), '1:30');
  assert.equal(formatCountdownClock(0.2), '0:01');
  assert.equal(formatCountdownClock(0), '0:00');
  assert.equal(formatCountdownClock(-1), '0:00');
  assert.equal(formatClock(89.1), '1:29');
});

test('delete and undo preserve completed values, other edits, and saved progress', async () => {
  let workout, progress, tree;
  const onProgress = value => { progress = value; };
  function Harness({ value }) { workout = useActiveWorkout(value, { onProgress }); return null; }
  await act(() => { tree = TestRenderer.create(<Harness value={session} />); });
  const ids = workout.setLogs.curl.map(s => s.id);
  await act(() => workout.markSetDone('curl'));
  assert.equal(workout.setLogs.curl[0].completed, true);
  await act(() => workout.deleteSet('curl', ids[0]));
  assert.equal(workout.totalSets, 2);
  assert.deepEqual(progress.setLogs.curl.map(s => s.setNumber), [1, 2]);
  await act(() => workout.updateSet('curl', ids[1], 'actualWeight', 55));
  await act(() => workout.undoDeleteSet());
  assert.equal(workout.totalSets, 3);
  assert.equal(workout.setLogs.curl[0].completed, true);
  assert.equal(workout.setLogs.curl[1].actualWeight, 55);
  assert.deepEqual(workout.setLogs.curl.map(s => s.id), ids);
  await act(() => workout.deleteSet('curl', ids[2]));
  const saved = JSON.parse(JSON.stringify(progress));
  await act(() => tree.unmount());
  await act(() => { tree = TestRenderer.create(<Harness value={{ ...session, resumeProgress: saved }} />); });
  assert.equal(workout.setLogs.curl.length, 2);
  assert.equal(workout.groups[0].exercises[0].targetSets, 2);
  await act(() => tree.unmount());
});

test('deleting every set persists an empty exercise and Undo restores the final set', async () => {
  let workout, progress, tree;
  const onProgress = value => { progress = value; };
  function Harness({ value }) { workout = useActiveWorkout(value, { onProgress }); return null; }
  await act(() => { tree = TestRenderer.create(<Harness value={session} />); });
  for (const id of workout.setLogs.curl.map(s => s.id)) await act(() => workout.deleteSet('curl', id));
  assert.equal(workout.totalSets, 0);
  assert.equal(progress.groups[0].exercises[0].targetSets, 0);
  assert.deepEqual(progress.setLogs.curl, []);
  const saved = JSON.parse(JSON.stringify(progress));
  await act(() => workout.undoDeleteSet());
  assert.equal(workout.totalSets, 1);
  assert.equal(workout.setLogs.curl[0].setNumber, 1);
  await act(() => tree.unmount());
  await act(() => { tree = TestRenderer.create(<Harness value={{ ...session, resumeProgress: saved }} />); });
  assert.equal(workout.totalSets, 0);
  assert.deepEqual(workout.setLogs.curl, []);
  await act(() => tree.unmount());
});


test('deleting one superset partner set preserves the other partner and allows undo', async () => {
  let workout, tree;
  const paired = { ...session, groups: [{ id: 'pair', kind: 'superset', exercises: [
    session.groups[0].exercises[0],
    { ...session.groups[0].exercises[0], id: 'pushdown', name: 'Pushdown' },
  ] }] };
  function Harness() { workout = useActiveWorkout(paired); return null; }
  await act(() => { tree = TestRenderer.create(<Harness />); });
  const other = JSON.stringify(workout.setLogs.pushdown);
  const id = workout.setLogs.curl[1].id;
  await act(() => workout.deleteSet('curl', id));
  assert.equal(workout.groups[0].exercises[0].targetSets, 2);
  assert.equal(workout.groups[0].exercises[1].targetSets, 3);
  assert.equal(JSON.stringify(workout.setLogs.pushdown), other);
  await act(() => workout.undoDeleteSet());
  assert.equal(workout.setLogs.curl[1].id, id);
  await act(() => tree.unmount());
});


test('split an active A2 superset preserves set data, focus, progress and reload', async () => {
  let workout, progress, tree;
  const onProgress = value => { progress = value; };
  const pair = { id:'paired', groups:[{id:'pair',kind:'superset',exercises:[
    {...session.groups[0].exercises[0], sourceMeta:{supersetPairId:'old-pair'}},
    {...session.groups[0].exercises[0],id:'pushdown',name:'Pushdown',sourceMeta:{supersetPairId:'old-pair'}},
  ]}]};
  function Harness({value}) { workout=useActiveWorkout(value,{onProgress}); return null; }
  await act(() => { tree=TestRenderer.create(<Harness value={pair}/>); });
  const initial=JSON.parse(JSON.stringify(progress));
  initial.state='DOING_A2';
  initial.setLogs.curl[0]={...initial.setLogs.curl[0],completed:true,actualWeight:55};
  await act(() => tree.unmount());
  await act(() => { tree=TestRenderer.create(<Harness value={{...pair,resumeProgress:initial}}/>); });
  assert.equal(workout.activeExerciseId,'pushdown');
  const logs=JSON.parse(JSON.stringify(workout.setLogs));
  await act(() => workout.splitGroup(0));
  assert.equal(workout.groups.length,2);
  assert.ok(workout.groups.every(g=>g.kind==='single'));
  assert.equal(workout.activeExerciseId,'pushdown');
  assert.equal(workout.state,'DOING_A1');
  assert.deepEqual(workout.setLogs,logs);
  assert.equal(workout.totalSets,6);
  assert.equal(workout.completedSets,1);
  assert.ok(workout.groups.every(g=>!g.exercises[0].sourceMeta.supersetPairId));
  const saved=JSON.parse(JSON.stringify(progress));
  await act(() => tree.unmount());
  await act(() => { tree=TestRenderer.create(<Harness value={{...pair,resumeProgress:saved}}/>); });
  assert.equal(workout.groups.length,2);
  assert.deepEqual(workout.setLogs,logs);
  assert.equal(workout.activeExerciseId,'pushdown');
  await act(() => tree.unmount());
});


test('splitting an earlier superset preserves the current exercise and rest timer', async () => {
  let workout, tree;
  const third={...session.groups[0].exercises[0],id:'third',name:'Third'};
  const value={...session,groups:[{id:'pair',kind:'superset',exercises:[
    session.groups[0].exercises[0], {...third,id:'partner',name:'Partner'},
  ]},{id:'later',kind:'single',exercises:[third]}],resumeProgress:{groupIndex:1,
    state:'BETWEEN_ROUND_REST',restStartedAt:new Date().toISOString()}};
  function Harness() { workout=useActiveWorkout(value); return null; }
  await act(() => { tree=TestRenderer.create(<Harness/>); });
  const rest=workout.restStartedAt;
  await act(() => workout.splitGroup(0));
  assert.equal(workout.groupIndex,2);
  assert.equal(workout.activeExerciseId,'third');
  assert.equal(workout.state,'BETWEEN_ROUND_REST');
  assert.equal(workout.restStartedAt,rest);
  await act(() => tree.unmount());
});

import { getWorkoutAccount, setWorkoutAccount, workoutStorageKey } from '../src/workout/account.js';
import * as sessionPersistence from '../src/workout/sessionPersistence.js';
import * as workoutStore from '../src/workout/store.js';
import { MOCK_SESSION as LIFECYCLE_SESSION } from '../src/workout/constants.js';

function withBrowserStorage(run) {
  const previousAccount = getWorkoutAccount();
  const previousWindow = globalThis.window;
  const previousStorage = globalThis.localStorage;
  const values = new Map();
  globalThis.window = {};
  globalThis.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  try { run(values); } finally {
    setWorkoutAccount(previousAccount);
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
}

test('completed workout cannot be restored or rewritten by stale progress', () => withBrowserStorage(values => {
  const snapshot = sessionPersistence.toCurrentSessionSnapshot(LIFECYCLE_SESSION);
  assert.equal(sessionPersistence.saveCurrentSessionSnapshot(snapshot), true);
  sessionPersistence.saveCompletedSessionSnapshot(snapshot.id, { session_id: snapshot.id });
  sessionPersistence.clearCurrentSessionSnapshot();
  assert.equal(sessionPersistence.saveCurrentSessionSnapshot(snapshot), false);
  values.set(workoutStorageKey('currentSession'), JSON.stringify(snapshot));
  assert.equal(sessionPersistence.loadCurrentSessionSnapshot(), null);
  assert.equal(values.has(workoutStorageKey('currentSession')), false);
}));

test('durable workout history prevents restoring a completed snapshot without its completion marker', () => withBrowserStorage(values => {
  const snapshot = sessionPersistence.toCurrentSessionSnapshot(LIFECYCLE_SESSION);
  assert.equal(sessionPersistence.saveCurrentSessionSnapshot(snapshot), true);
  assert.equal(workoutStore.saveSession({ id: snapshot.id }), true);
  assert.equal(sessionPersistence.loadCurrentSessionSnapshot(), null);
  assert.equal(values.has(workoutStorageKey('currentSession')), false);
}));

test('local history deduplicates the workout identity while preserving distinct workouts', () => withBrowserStorage(() => {
  workoutStore.saveSession({ id: 'legacy-local-id', session_id: 'same-workout', totalSets: 6 });
  workoutStore.saveSession({ id: 'same-workout', session_id: 'same-workout', totalSets: 6 });
  assert.equal(workoutStore.getSessions().length, 1);
  workoutStore.saveSession({ id: 'another-workout', session_id: 'another-workout', totalSets: 3 });
  assert.equal(workoutStore.getSessions().length, 2);
}));

test('legacy duplicate browser records count once without merging distinct workouts', () => withBrowserStorage(values => {
  values.set(workoutStorageKey('workout_sessions'), JSON.stringify([
    { id: 'old-copy-1', session_id: 'completed-workout', totalTime: 34 },
    { id: 'old-copy-2', session_id: 'completed-workout', totalTime: 96 },
    { id: 'another-workout', session_id: 'another-workout', totalTime: 20 },
  ]));
  const sessions = workoutStore.getSessions();
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].totalTime, 34);
}));

test('active and completed workout snapshots are scoped to the signed-in account', () => withBrowserStorage(values => {
  const first = '00000000-0000-4000-8000-000000000001';
  const second = '00000000-0000-4000-8000-000000000002';
  values.set('currentSession', JSON.stringify(LIFECYCLE_SESSION));
  setWorkoutAccount(first);
  assert.equal(sessionPersistence.loadCurrentSessionSnapshot(), null);
  const snapshot = sessionPersistence.toCurrentSessionSnapshot(LIFECYCLE_SESSION);
  assert.equal(sessionPersistence.saveCurrentSessionSnapshot(snapshot), true);
  workoutStore.saveSession({ id: 'separate-completed-session' });
  setWorkoutAccount(second);
  assert.equal(sessionPersistence.loadCurrentSessionSnapshot(), null);
  assert.deepEqual(workoutStore.getSessions(), []);
  setWorkoutAccount(first);
  assert.equal(sessionPersistence.loadCurrentSessionSnapshot().id, snapshot.id);
  assert.equal(workoutStore.getSessions().length, 1);
}));
