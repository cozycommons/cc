import {rename, mkdtemp, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {gzipSync} from 'node:zlib';
import {run} from './child.mjs';
import {CliError, redact} from './result.mjs';

const TABLE = 'perf_events';
const WAIT_MS = 120_000;

function checkDay(day, now) {
  const start = /^\d{4}-\d{2}-\d{2}$/.test(day || '') ? Date.parse(`${day}T00:00:00Z`) : NaN;
  if (Number.isNaN(start) || !new Date(start).toISOString().startsWith(day)) throw new CliError('INVALID', 'Pass a UTC day: --day 2026-12-20.');
  if (start + 86_400_000 > now) throw new CliError('INVALID', `${day} is not over in UTC, so its archive would be short.`);
}

// A day that was cut off looks like a quiet day, so nothing is written unless every line is there.
function checkWhole(text, expected) {
  const lines = text ? text.replace(/\n$/, '').split('\n') : [];
  if (!/^\d+$/.test(expected ?? '')) throw new CliError('INCONCLUSIVE', 'The server did not say how many events the day has.');
  const whole = (!text || text.endsWith('\n')) && lines.every((line) => {
    try { return Boolean(JSON.parse(line)?.received_at); } catch { return false; }
  });
  if (!whole || lines.length !== Number(expected)) {
    throw new CliError('INCONCLUSIVE', `The day came through broken: ${lines.length} of ${expected} events.`, {data: {rows: lines.length, expected: Number(expected)}});
  }
  return lines.length;
}

async function freeze(file, day, deps) {
  const child = await run(deps.paths.fridge, [
    'table', 'put', file, '--table', TABLE, '--partition', day, '--name', 'events', '--purpose', `Cozy perf events received on ${day} UTC`,
  ], {cwd: deps.cwd});
  if (child.missing) throw new CliError('INCONCLUSIVE', 'The fridge command is not on this computer.');
  let result;
  try { result = JSON.parse(child.stdout); } catch { /* handled below */ }
  if (child.status === 0 && result) return result;
  const why = result?.error || child.stderr.trim().split('\n').at(-1) || 'fridge gave no answer';
  throw new CliError('INCONCLUSIVE', `The day was not frozen: ${redact(typeof why === 'string' ? why : JSON.stringify(why)).slice(0, 400)}`);
}

export async function archive({values}, deps, get) {
  const {day} = values;
  checkDay(day, Date.now());
  const out = values.out && resolve(deps.cwd, values.out);
  if (!out && !values.freeze) throw new CliError('INVALID', 'Say where the day goes: --out <file>, --freeze, or both.');
  if (out && !/\.(ndjson|jsonl)(\.gz)?$/.test(out)) throw new CliError('INVALID', '--out ends in .ndjson.gz or .ndjson.');
  const found = await get('/v1/archive/export', {day}, {waitMs: WAIT_MS, read: (text, headers) => ({text, count: headers.get('x-cozy-perf-count')})});
  if (!found) throw new CliError('INCONCLUSIVE', 'This server has no archive of events.', {hint: 'Set COZY_PERF_URL to the perf ingest server.'});
  const rows = checkWhole(found.text, found.count);

  const folder = await mkdtemp(join(tmpdir(), 'cozy-perf-archive-'));
  try {
    const name = out ?? join(folder, `perf-events-${day}.ndjson.gz`);
    // Beside its last place, so that the move is a rename and a killed run leaves no half file under the real name.
    const part = `${name}.part`;
    try {
      await writeFile(part, name.endsWith('.gz') ? gzipSync(found.text, {level: 9}) : found.text, {mode: 0o600});
      await rename(part, name);
    } catch {
      await rm(part, {force: true});
      throw new CliError('INVALID', '--out could not be written.');
    }
    const data = {day, rows, bytes: (await stat(name)).size, file: out ?? null, frozen: null};
    const text = [`${day}: ${rows} events${out ? ` in ${values.out}` : ''}`];
    if (values.freeze && !rows) text.push('Nothing to freeze.');
    else if (values.freeze) {
      try {
        data.frozen = await freeze(name, day, deps);
      } catch (error) {
        error.data = data;
        throw error;
      }
      text.push(`Frozen as ${TABLE}, partition ${day}.`);
    }
    return {data, text};
  } finally {
    await rm(folder, {recursive: true, force: true});
  }
}
