import assert from 'node:assert/strict';
import test from 'node:test';
import { createLoadTracker, decodePhotoCode, STAGE_LIMITS_MS } from '../src/index.mjs';

function follow(options) {
  const seen = [];
  return { seen, tracker: createLoadTracker({ ...options, onChange: (state) => seen.push(state) }) };
}
const fakeTime = (t) => t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 11, 26) });

test('a load goes through its stages in order and never back', (t) => {
  fakeTime(t);
  const { seen, tracker } = follow();
  for (const stage of ['auth', 'manifest', 'download', 'connect', 'warm', 'download', 'nowhere', 'ready']) tracker.stage(stage);
  tracker.ready();
  assert.deepEqual(seen.map(({ stage }) => stage), ['connect', 'auth', 'manifest', 'download', 'warm', 'ready']);
  assert.equal(tracker.state().status, 'ready');
});

test('a percentage shows only when the total is known, and never goes back', (t) => {
  fakeTime(t);
  const { tracker } = follow();
  tracker.stage('download', { label: 'Opening Bath Time…' });
  assert.deepEqual([tracker.state().percent, tracker.state().detail, tracker.state().text], [null, '', 'Opening Bath Time…']);
  const detail = (update) => tracker.progress(update).detail;
  assert.equal(detail({ bytes: 500 }), '');
  assert.equal(detail({ bytes: 1000, bytesTotal: 2000 }), '50%');
  assert.equal(detail({ bytes: 1200, bytesTotal: 8000 }), '50%', 'a total that grew does not take back what was shown');
  assert.equal(detail({ bytes: 900, bytesTotal: 1000 }), '50%', 'an older count is ignored');
  assert.equal(detail({ bytes: 1300 }), '50%');
  assert.equal(detail({ bytes: 9999, bytesTotal: 5000 }), '100%');
  tracker.stage('warm');
  assert.equal(tracker.state().percent, null);
});

test('files are counted when bytes are not, and a usual time is all that is left otherwise', (t) => {
  fakeTime(t);
  const { tracker } = follow();
  tracker.stage('manifest', { expectedMs: 7600 });
  assert.equal(tracker.state().detail, 'usually about 8 s');
  assert.equal(tracker.progress({ items: 3, itemsTotal: 12 }).detail, '3 of 12 files');
  assert.equal(tracker.progress({ items: 4 }).detail, '4 of 12 files');
  assert.equal(tracker.progress({ items: 2 }).detail, '4 of 12 files');
});

test('each stage turns slow and then stuck in its own time, with a code made on the spot', (t) => {
  fakeTime(t);
  for (const [stage, limit] of Object.entries(STAGE_LIMITS_MS)) {
    const { tracker } = follow();
    tracker.stage(stage);
    t.mock.timers.tick(limit / 2 - 1);
    assert.equal(tracker.state().status, 'loading');
    t.mock.timers.tick(1);
    assert.equal(tracker.state().status, 'slow');
    t.mock.timers.tick(limit / 2);
    const { status, code, at } = tracker.state();
    assert.equal(status, 'stuck');
    assert.equal(at, Date.now());
    const { stage: decoded, errorClass, tracePrefix } = decodePhotoCode(code);
    assert.deepEqual([decoded, errorClass, tracePrefix], [stage, 'stalled', tracker.trace.slice(0, 7)]);
    tracker.dispose();
  }
});

test('progress holds the stall off and clears it, but a repeat of the same count does not', (t) => {
  fakeTime(t);
  const { tracker } = follow();
  tracker.stage('download');
  for (let bytes = 1; bytes <= 5; bytes += 1) {
    t.mock.timers.tick(4000);
    tracker.progress({ bytes });
  }
  assert.equal(tracker.state().status, 'loading');
  t.mock.timers.tick(9000);
  tracker.progress({ bytes: 5 });
  t.mock.timers.tick(1000);
  assert.equal(tracker.state().status, 'stuck');
  tracker.progress({ bytes: 6 });
  assert.deepEqual([tracker.state().status, tracker.state().code], ['loading', null]);
});

test('a page may set its own limits', (t) => {
  fakeTime(t);
  const { tracker } = follow({ limits: { connect: [100, 1000] } });
  t.mock.timers.tick(100);
  assert.equal(tracker.state().status, 'slow');
  t.mock.timers.tick(899);
  assert.equal(tracker.state().status, 'slow');
  t.mock.timers.tick(1);
  assert.equal(tracker.state().status, 'stuck');
});

test('a load that ended stays ended', (t) => {
  fakeTime(t);
  const failed = follow().tracker;
  failed.stage('download');
  const { code } = failed.fail('http_5xx');
  assert.deepEqual([decodePhotoCode(code).stage, decodePhotoCode(code).errorClass], ['download', 'http_5xx']);
  t.mock.timers.tick(60_000);
  failed.stage('warm');
  failed.progress({ bytes: 5 });
  failed.ready();
  assert.deepEqual([failed.state().status, failed.state().code], ['error', code]);

  const done = follow().tracker;
  done.ready();
  t.mock.timers.tick(60_000);
  done.fail('timeout');
  assert.equal(done.state().status, 'ready');
});

test('a game that got stuck can still open', (t) => {
  fakeTime(t);
  const { tracker } = follow();
  t.mock.timers.tick(5000);
  assert.equal(tracker.state().status, 'stuck');
  assert.deepEqual([tracker.ready().status, tracker.state().code], ['ready', null]);
});

test('a retry has a new trace that names the one before it', (t) => {
  fakeTime(t);
  const { seen, tracker } = follow();
  tracker.fail('timeout');
  const next = tracker.retry();
  assert.equal(tracker.state().status, 'retry');
  assert.notEqual(next.trace, tracker.trace);
  assert.equal(next.state().parentTrace, tracker.trace);
  assert.equal(seen.at(-1), next.state());
  t.mock.timers.tick(5000);
  assert.equal(next.state().status, 'stuck');
  assert.equal(tracker.state().status, 'retry');
});

test('nothing fires after dispose', (t) => {
  fakeTime(t);
  const { seen, tracker } = follow();
  tracker.dispose();
  t.mock.timers.tick(60_000);
  assert.equal(seen.length, 1);
});
