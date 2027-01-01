#!/usr/bin/env node
/**
 * Parse Black Ops 1 Zombies boot-to-moving time budgets from either:
 *   1. Rig logs with leading second timestamps (e.g. solo1.log, solo3.log, gap1.log), or
 *   2. Browser console logs containing `[cozy-boot]` markers and/or `[webgpu-perf]` lines.
 *
 * Usage:
 *   node scripts/bo1-boot-budget.mjs <log> [log2 ...] [--json]
 *   node scripts/bo1-boot-budget.mjs --compare <before.log> <after.log> [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const FLOW_WINDOW_S = 6.0; // rig `flow` checks 3 consecutive 2 s intervals

const round1 = (value) => (value == null || !Number.isFinite(value) ? null : Math.round(value * 10) / 10);
const diff = (a, b) => (a != null && b != null && b >= a ? round1(b - a) : null);

function parseRigLog(text, source) {
  const lines = text.split(/\r?\n/);
  const runs = [];
  const active = new Map();

  const startRun = (player, t, map = '') => {
    const run = {
      source,
      kind: 'rig',
      player,
      map,
      mode: 'solo',
      tOpen: t,
      tRunning: null,
      tStarting: null,
      tZones: null,
      tMapRan: null,
      tInMenus: null,
      tPartyHost: null,
      tPartyGo: null,
      tInGame: null,
      tFlow: null,
    };
    active.set(player, run);
    runs.push(run);
    return run;
  };

  let roomTime = null;
  for (const raw of lines) {
    const m = /^\s*(\d+(?:\.\d+)?)\s+(.*)$/.exec(raw);
    if (!m) continue;
    const t = Number(m[1]);
    const body = m[2];

    if (/^room\s+/.test(body)) {
      roomTime = t;
      continue;
    }

    const opened = /^opened\s+([a-z])(?:\s+(.*))?$/.exec(body);
    if (opened) {
      const mapMatch = /map=([a-z0-9_]+)/i.exec(opened[2] || '');
      startRun(opened[1], t, mapMatch ? mapMatch[1] : '');
      continue;
    }

    const closed = /^closed\s+([a-z])\b/.exec(body);
    if (closed) {
      active.delete(closed[1]);
      continue;
    }

    const pageSays = /^page\s+([a-z])\s+says:\s*(.+)$/.exec(body);
    if (pageSays) {
      const [, player, msg] = pageSays;
      const run = active.get(player) || startRun(player, roomTime ?? t);
      if (msg === 'running' && run.tRunning == null) run.tRunning = t;
      else if (/^starting\s+(zombie[a-z0-9_]*|your map)\b/.test(msg) && run.tStarting == null) {
        run.tStarting = t;
        const mapMatch = /^starting\s+(zombie[a-z0-9_]*)/.exec(msg);
        if (mapMatch) run.map = mapMatch[1];
      } else if (msg === 'in the game' && run.tInGame == null) {
        run.tInGame = t;
      } else if (/waiting for friends|looking for the host|starting with \d+/.test(msg)) {
        run.mode = 'coop';
      }
      continue;
    }

    const loaded = /^loaded\s+([a-z])\s+in\s+\d+s\s+(\{.*\})/.exec(body);
    if (loaded) {
      const run = active.get(loaded[1]);
      if (run && run.tInMenus == null) run.tInMenus = t;
      continue;
    }

    const core = /^([a-z])\s+\[[^\]]+\]\s+\[[^\]]+\]\s+(.+)$/.exec(body);
    if (core) {
      const [, player, msg] = core;
      const run = active.get(player) || startRun(player, roomTime ?? t);
      const zones = /bo1zm:\s+Zombies zones for\s+([a-z0-9_]+)/.exec(msg);
      if (zones && run.tZones == null) {
        run.tZones = t;
        if (!run.map) run.map = zones[1];
      }
      const ranMap = /bo1zm:\s+ran "map\s+([a-z0-9_]+)"/.exec(msg);
      if (ranMap && run.tMapRan == null) {
        run.tMapRan = t;
        run.map = ranMap[1];
      }
      if (/bo1zm:\s+ran "xstartpartyhost"/.test(msg)) {
        run.mode = 'coop';
        if (run.tPartyHost == null) run.tPartyHost = t;
      }
      if (/bo1zm:\s+ran "xpartygo"/.test(msg)) {
        run.mode = 'coop';
        if (run.tPartyGo == null) run.tPartyGo = t;
      }
      continue;
    }

    if (/^until\s+\*\s+s\.state>=10&&s\.menus===0\s+OK\b/.test(body)) {
      for (const run of active.values()) {
        if (run.tInGame == null) run.tInGame = t;
      }
      continue;
    }

    const flow = /^flow\s+(\*|[a-z]+)\s+\d+\s+(\{.*\})/.exec(body);
    if (flow) {
      const targets = flow[1] === '*' ? [...active.values()] : flow[1].split('').map((p) => active.get(p)).filter(Boolean);
      for (const run of targets) {
        if (run.tInGame != null && run.tFlow == null) run.tFlow = t;
      }
    }
  }

  return runs
    .filter((r) => r.tRunning != null || r.tZones != null || r.tInGame != null)
    .map((r) => {
      const mapCmdAt = r.mode === 'coop' ? (r.tPartyGo ?? r.tPartyHost) : r.tStarting;
      const mapDoneAt = r.mode === 'coop' ? r.tPartyGo : r.tMapRan;
      const first3d = r.tInGame != null && r.tFlow != null
        ? round1(Math.max(0, (r.tFlow - r.tInGame) - FLOW_WINDOW_S))
        : null;
      const movingAt = r.tFlow != null ? r.tFlow - FLOW_WINDOW_S : null;
      return {
        source: r.source,
        kind: 'rig',
        player: r.player,
        mode: r.mode,
        map: r.map || 'unknown',
        phases: {
          page_to_runtime: diff(r.tOpen, r.tRunning),
          runtime_to_map_cmd: diff(r.tRunning, mapCmdAt),
          boot_to_zones: diff(mapCmdAt ?? r.tRunning, r.tZones),
          zone_load: diff(r.tZones, mapDoneAt),
          opening_film: r.mode === 'coop' ? 0 : diff(mapDoneAt, r.tInGame),
          first_3d_hitches: first3d,
          total_to_in_game: diff(r.tOpen, r.tInGame),
          total_to_moving: diff(r.tOpen, movingAt),
        },
      };
    });
}

function parseConsoleLog(text, source) {
  const lines = text.split(/\r?\n/);
  const marks = {};
  let map = '';
  let wasmFetchMs = null;
  let wasmCompileMs = null;
  let introSkipPresses = 0;
  let saw3d = false;
  let first3dHitchS = 0;
  let perfAfterMapS = 0;
  let sawMapRan = false;
  let sawZones = false;
  let filmPerfS = 0;

  for (const raw of lines) {
    const boot = /\[cozy-boot\]\s+\+(\d+)ms\s+([a-z0-9-]+)(?:\s+(.*))?$/.exec(raw);
    if (boot) {
      const sec = Number(boot[1]) / 1000;
      const stage = boot[2];
      const detail = (boot[3] || '').trim();
      if (marks[stage] == null) marks[stage] = sec;
      if (stage === 'wasm') {
        const fm = /fetch=(\d+)ms/.exec(detail);
        const cm = /compile=(\d+)ms/.exec(detail);
        if (fm) wasmFetchMs = Number(fm[1]);
        if (cm) wasmCompileMs = Number(cm[1]);
      }
      if ((stage === 'map-sent' || stage === 'in-game' || stage === 'match-ready' || stage === 'packs') && detail) {
        const token = detail.split(/\s+/)[0];
        if (/^zombie[a-z0-9_]+$/.test(token)) map = token;
      }
      if (stage === 'intro-skip') {
        const pm = /presses=(\d+)/.exec(detail);
        if (pm) introSkipPresses = Number(pm[1]);
      }
      continue;
    }

    const zones = /bo1zm:\s+Zombies zones for\s+([a-z0-9_]+)/.exec(raw);
    if (zones) {
      sawZones = true;
      if (!map) map = zones[1];
      continue;
    }

    const ranMap = /bo1zm:\s+ran "map\s+([a-z0-9_]+)"/.exec(raw);
    if (ranMap) {
      sawMapRan = true;
      map = ranMap[1];
      continue;
    }

    const perf = /\[webgpu-perf\]\s+(\d+(?:\.\d+)?)s:\s+(\d+(?:\.\d+)?)\s+fps.*?,\s+(\d+)\s+draws\/f/.exec(raw);
    if (perf) {
      const winS = Number(perf[1]);
      const fps = Number(perf[2]);
      const draws = Number(perf[3]);
      if (sawMapRan && !saw3d) {
        if (draws >= 100) {
          saw3d = true;
          if (fps < 15 || winS > 5.5) first3dHitchS += winS;
        } else if (draws <= 30) {
          // 4 draws/f @ 60 fps is the Bink opening film; a long window >5.5s with <=30 draws is the first-frame stall.
          if (winS > 5.5 && fps < 25) {
            first3dHitchS += winS;
            saw3d = true;
          } else {
            filmPerfS += winS;
          }
        }
        perfAfterMapS += winS;
      } else if (saw3d && (fps < 15 || winS > 5.5) && first3dHitchS < 90) {
        first3dHitchS += winS;
      }
    }
  }

  if (!Object.keys(marks).length && !sawZones && !sawMapRan) return [];

  const tRuntime = marks.runtime ?? null;
  const tMapSent = marks['map-sent'] ?? marks['match-ready'] ?? null;
  const tInGame = marks['in-game'] ?? null;
  const first3d = saw3d ? round1(first3dHitchS) : null;
  const totalInGame = tInGame != null ? round1(tInGame) : null;
  const totalMoving = totalInGame != null && first3d != null ? round1(totalInGame + first3d) : null;
  const filmEstimate = !Object.keys(marks).length && sawMapRan ? round1(filmPerfS) : null;

  return [{
    source,
    kind: Object.keys(marks).length ? 'console-boot' : 'console-perf',
    player: 'a',
    mode: 'solo',
    map: map || 'unknown',
    details: {
      ready_s: marks.ready != null ? round1(marks.ready) : null,
      js_s: marks.js != null ? round1(marks.js) : null,
      packs_s: marks.packs != null ? round1(marks.packs) : null,
      wasm_s: marks.wasm != null ? round1(marks.wasm) : null,
      wasm_fetch_ms: wasmFetchMs,
      wasm_compile_ms: wasmCompileMs,
      first_frame_s: marks['first-frame'] != null ? round1(marks['first-frame']) : null,
      intro_skip_presses: introSkipPresses,
    },
    phases: {
      page_to_runtime: tRuntime != null ? round1(tRuntime) : null,
      runtime_to_map_cmd: diff(tRuntime, tMapSent),
      boot_to_zones: null,
      zone_load: null,
      opening_film: filmEstimate ?? (tMapSent != null && tInGame != null ? diff(tMapSent, tInGame) : null),
      first_3d_hitches: first3d,
      total_to_in_game: totalInGame,
      total_to_moving: totalMoving ?? (perfAfterMapS > 0 ? round1(perfAfterMapS) : null),
    },
  }];
}

export function parseBootLog(text, source = 'log') {
  const rigRuns = parseRigLog(text, source);
  if (rigRuns.length) return rigRuns;
  return parseConsoleLog(text, source);
}

const fmt = (value) => (value == null ? '—' : `${value.toFixed(1)}s`);
const fmtDelta = (a, b) => {
  if (a == null || b == null) return '—';
  const d = round1(b - a);
  return `${d > 0 ? '+' : ''}${d.toFixed(1)}s`;
};

export function formatTable(runs) {
  const headers = [
    'Run', 'Map', 'Mode', 'Boot->Run', 'Run->Cmd', 'Cmd->Zones', 'ZoneLoad', 'OpenFilm', '3D Hitch', 'InGame', 'Moving',
  ];
  const rows = runs.map((r) => [
    `${path.basename(r.source)}:${r.player}`,
    r.map,
    r.mode,
    fmt(r.phases.page_to_runtime),
    fmt(r.phases.runtime_to_map_cmd),
    fmt(r.phases.boot_to_zones),
    fmt(r.phases.zone_load),
    fmt(r.phases.opening_film),
    fmt(r.phases.first_3d_hitches),
    fmt(r.phases.total_to_in_game),
    fmt(r.phases.total_to_moving),
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const line = (cells) => `| ${cells.map((c, i) => c.padEnd(widths[i])).join(' | ')} |`;
  const sep = `| ${widths.map((w) => '-'.repeat(w)).join(' | ')} |`;
  return [line(headers), sep, ...rows.map(line)].join('\n');
}

export function formatComparison(before, after) {
  const keys = [
    ['page_to_runtime', 'Page -> Runtime'],
    ['runtime_to_map_cmd', 'Runtime -> Map cmd'],
    ['boot_to_zones', 'Cmd -> Zones'],
    ['zone_load', 'Zone load'],
    ['opening_film', 'Opening film'],
    ['first_3d_hitches', 'First 3D hitches'],
    ['total_to_in_game', 'Total -> In game'],
    ['total_to_moving', 'Total -> Moving'],
  ];
  const rows = keys.map(([key, label]) => [
    label,
    fmt(before.phases[key]),
    fmt(after.phases[key]),
    fmtDelta(before.phases[key], after.phases[key]),
  ]);
  const headers = ['Phase', `Before (${before.map})`, `After (${after.map})`, 'Delta'];
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const line = (cells) => `| ${cells.map((c, i) => c.padEnd(widths[i])).join(' | ')} |`;
  const sep = `| ${widths.map((w) => '-'.repeat(w)).join(' | ')} |`;
  return [line(headers), sep, ...rows.map(line)].join('\n');
}

function main(argv) {
  const asJson = argv.includes('--json');
  const compareIdx = argv.indexOf('--compare');
  const files = argv.filter((arg) => !arg.startsWith('--'));
  if (!files.length) {
    console.error('Usage: node scripts/bo1-boot-budget.mjs <log> [log2 ...] [--compare <before> <after>] [--json]');
    process.exit(1);
  }
  if (compareIdx >= 0) {
    if (files.length < 2) {
      console.error('--compare requires two log files: <before.log> <after.log>');
      process.exit(1);
    }
    const beforeRuns = parseBootLog(fs.readFileSync(files[0], 'utf8'), files[0]);
    const afterRuns = parseBootLog(fs.readFileSync(files[1], 'utf8'), files[1]);
    if (!beforeRuns.length || !afterRuns.length) {
      console.error('Could not extract boot runs from both logs.');
      process.exit(1);
    }
    if (asJson) {
      console.log(JSON.stringify({ before: beforeRuns[0], after: afterRuns[0] }, null, 2));
    } else {
      console.log(formatComparison(beforeRuns[0], afterRuns[0]));
    }
    return;
  }
  const allRuns = files.flatMap((file) => parseBootLog(fs.readFileSync(file, 'utf8'), file));
  if (asJson) {
    console.log(JSON.stringify(allRuns, null, 2));
  } else {
    console.log(formatTable(allRuns));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
