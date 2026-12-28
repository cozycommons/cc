import assert from 'node:assert/strict';
import test from 'node:test';
import { formatComparison, formatTable, parseBootLog } from './bo1-boot-budget.mjs';

const RIG_SAMPLE = `
 102.6 room zm-sample
 103.7 page a says: running
 104.7 page a says: starting zombie_theater
 106.7     a [info] [core] bo1zm: Zombies zones for zombie_theater
 110.7     a [info] [core] bo1zm: ran "map zombie_theater"
 136.6 until * s.state>=10&&s.menus===0 OK [{"state":10,"party":0,"menus":0,"frames":3448}]
 168.8 flow * 60 {"a":3}
 338.5 closed a
 338.9 opened a map=zombie_pentagon
 339.7 page a says: running
 340.7 page a says: starting zombie_pentagon
 342.7     a [info] [core] bo1zm: Zombies zones for zombie_pentagon
 348.8     a [info] [core] bo1zm: ran "map zombie_pentagon"
 436.7 until * s.state>=10&&s.menus===0 OK [{"state":10,"party":0,"menus":0,"frames":7550}]
 475.4 flow * 60 {"a":3}
`;

const CONSOLE_BOOT_SAMPLE = `
[cozy-boot] +40ms ready
[cozy-boot] +180ms js bo1zm.js
[cozy-boot] +210ms packs zombie_theater
[cozy-boot] +1400ms wasm fetch=300ms compile=1100ms
[cozy-boot] +1450ms script bo1zm
[cozy-boot] +1700ms runtime bo1zm
[cozy-boot] +2000ms first-frame
[cozy-boot] +2020ms match-ready zombie_theater
[cozy-boot] +2030ms map-sent zombie_theater
[info] [core] [t1] bo1zm: Zombies zones for zombie_theater
[info] [core] [t1] bo1zm: ran "map zombie_theater"
[cozy-boot] +8200ms intro-skip zombie_theater presses=3
[cozy-boot] +8200ms in-game zombie_theater
[info] [core] [t2] [webgpu-perf] 6.5s: 0.4 fps (1%=0.4), 1400 draws/f, 1.0 submits/f
[info] [core] [t2] [webgpu-perf] 5.0s: 58.0 fps (1%=42.0), 1450 draws/f, 1.0 submits/f
`;

test('parses multi-map solo rig logs into exact per-phase seconds', () => {
  const runs = parseBootLog(RIG_SAMPLE, 'solo-sample.log');
  assert.equal(runs.length, 2);
  assert.equal(runs[0].map, 'zombie_theater');
  assert.deepEqual(runs[0].phases, {
    page_to_runtime: 1.1,
    runtime_to_map_cmd: 1.0,
    boot_to_zones: 2.0,
    zone_load: 4.0,
    opening_film: 25.9,
    first_3d_hitches: 26.2,
    total_to_in_game: 34.0,
    total_to_moving: 60.2,
  });
  assert.equal(runs[1].map, 'zombie_pentagon');
  assert.equal(runs[1].phases.opening_film, 87.9);
  assert.equal(runs[1].phases.total_to_in_game, 97.8);
});

test('parses browser console logs with [cozy-boot] and [webgpu-perf] markers', () => {
  const runs = parseBootLog(CONSOLE_BOOT_SAMPLE, 'console-after.log');
  assert.equal(runs.length, 1);
  const [run] = runs;
  assert.equal(run.map, 'zombie_theater');
  assert.equal(run.details.wasm_fetch_ms, 300);
  assert.equal(run.details.wasm_compile_ms, 1100);
  assert.equal(run.details.intro_skip_presses, 3);
  assert.equal(run.phases.page_to_runtime, 1.7);
  assert.equal(run.phases.runtime_to_map_cmd, 0.3);
  assert.equal(run.phases.first_3d_hitches, 6.5);
  assert.equal(run.phases.total_to_in_game, 8.2);
  assert.equal(run.phases.total_to_moving, 14.7);
});

test('formats table and before/after comparison cleanly', () => {
  const before = parseBootLog(RIG_SAMPLE, 'before.log')[0];
  const after = parseBootLog(CONSOLE_BOOT_SAMPLE, 'after.log')[0];
  const table = formatTable([before, after]);
  assert.match(table, /zombie_theater/);
  assert.match(table, /25\.9s/);
  const cmp = formatComparison(before, after);
  assert.match(cmp, /Total -> Moving/);
  assert.match(cmp, /-45\.5s/);
});
