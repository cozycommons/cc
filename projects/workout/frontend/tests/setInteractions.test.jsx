import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { SetRow } from '../src/workout/components/ExerciseBlock.jsx';
import { useActiveWorkout } from '../src/workout/hooks/useActiveWorkout.js';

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
  const snapshot = sessionPersistence.saveCurrentSessionSnapshot(LIFECYCLE_SESSION);
  assert.ok(snapshot);
  sessionPersistence.saveCompletedSessionSnapshot(snapshot.id, { session_id: snapshot.id });
  sessionPersistence.clearCurrentSessionSnapshot();
  assert.equal(sessionPersistence.saveCurrentSessionSnapshot(snapshot), null);
  values.set(workoutStorageKey('currentSession'), JSON.stringify(snapshot));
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
  const snapshot = sessionPersistence.saveCurrentSessionSnapshot(LIFECYCLE_SESSION);
  assert.ok(snapshot);
  workoutStore.saveSession({ id: snapshot.id });
  setWorkoutAccount(second);
  assert.equal(sessionPersistence.loadCurrentSessionSnapshot(), null);
  assert.deepEqual(workoutStore.getSessions(), []);
  setWorkoutAccount(first);
  assert.equal(sessionPersistence.loadCurrentSessionSnapshot().id, snapshot.id);
  assert.equal(workoutStore.getSessions().length, 1);
}));
