import { createHash } from 'node:crypto';

// This mirrors projects/commons/backend/maple/logic.py: the same entries must be accepted, with the same run_id,
// totals, rates and error text. tests/parity.json holds that module's own answers.

export class RunError extends Error {}

/** One stored log line, in the shape of the Postgres table it replaces. */
export type Run = {
  run_id: string;
  log_date: string;
  map: string;
  map_read: string | null;
  level: number | null;
  class: string | null;
  party: number | null;
  exp: number;
  seconds: number;
  mesos: number;
  mesos_seconds: number;
  potion_cost: number | null;
  potion_seconds: number | null;
  estimated: boolean;
  source_install: string | null;
  source_updated: number | null;
};

type Identity = Pick<Run, 'source_install' | 'log_date' | 'map' | 'level' | 'party' | 'class'>;

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Python's json.dumps escapes DEL and everything outside ASCII. */
const ascii = (value: string) => JSON.stringify(value)
  .replace(/[\u007f-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** The id covers a line's key and never its totals, which grow while the player stays on the map. */
export function runId(run: Identity) {
  return sha256(`{"class":${ascii(run.class ?? '')},"date":${ascii(run.log_date)},"install":${ascii(run.source_install ?? '')}` +
    `,"level":${run.level},"map":${ascii(run.map)},"party":${run.party},"producer":"exp"}`);
}

/** Python's round(): a tie goes to the even neighbour. */
function roundEven(value: number) {
  const floor = Math.floor(value);
  const rest = value - floor;
  return (rest > 0.5 || (rest === 0.5 && floor % 2 !== 0) ? floor + 1 : floor) + 0;
}

/** Python's round(value, 1). Only a quarter can be an exact tie. */
const roundTenth = (value: number) =>
  Math.abs((value * 4) % 2) === 1 ? roundEven(value * 10) / 10 : Number(value.toFixed(1));

function number(value: unknown, field: string) {
  if (typeof value !== 'number') throw new RunError(`${field} must be a number`);
  if (!Number.isFinite(value) || Math.abs(value) > 1e15) throw new RunError(`${field} is out of range`);
  return value;
}

const optionalNumber = (raw: Record<string, unknown>, field: string) =>
  raw[field] === undefined || raw[field] === null ? null : number(raw[field], field);

function optionalInteger(raw: Record<string, unknown>, field: string, low: number, high: number) {
  const value = raw[field] ?? null;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new RunError(`${field} must be an integer`);
  if (value < low || value > high) throw new RunError(`${field} must be between ${low} and ${high}`);
  return value;
}

/** Cuts by code point, as Python does. */
const clip = (value: string, length: number) => value.length <= length ? value : [...value].slice(0, length).join('');

function optionalText(raw: Record<string, unknown>, field: string, length: number) {
  const value = raw[field] ?? null;
  if (value === null) return null;
  if (typeof value !== 'string') throw new RunError(`${field} must be a string`);
  return clip(value, length);
}

function notNegative(value: number | null, field: string) {
  if (value !== null && value < 0) throw new RunError(`${field} must be >= 0`);
  return value;
}

export function isDate(value: string) {
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

/** Checks one overlay log entry, exactly as exp_log.json holds it, and shapes it for storage. */
export function normalizeRun(raw: unknown): Run {
  if (!isObject(raw)) throw new RunError('run must be an object');
  const { date, map } = raw;
  if (typeof date !== 'string') throw new RunError('date is required');
  if (!isDate(date)) throw new RunError('date must be an ISO date (YYYY-MM-DD)');
  if (typeof map !== 'string' || !map.trim() || clip(map, 200) !== map) throw new RunError('map must be a non-empty string');
  const exp = number(raw.exp, 'exp');
  const seconds = number(raw.seconds, 'seconds');
  notNegative(seconds, 'seconds');
  const mesos = optionalNumber(raw, 'mesos') ?? 0;
  const mesosSeconds = optionalNumber(raw, 'mesos_seconds') ?? 0;
  notNegative(mesosSeconds, 'mesos_seconds');
  const potionCost = notNegative(optionalNumber(raw, 'potion_cost'), 'potion_cost');
  const potionSeconds = notNegative(optionalNumber(raw, 'potion_seconds'), 'potion_seconds');
  const estimated = raw.estimated ?? false;
  if (typeof estimated !== 'boolean') throw new RunError('estimated must be a boolean');
  const run = {
    log_date: date,
    map,
    map_read: optionalText(raw, 'map_read', 200),
    level: optionalInteger(raw, 'level', 1, 300),
    class: optionalText(raw, 'class', 80),
    party: optionalInteger(raw, 'party', 1, 6),
    exp: roundEven(exp),
    seconds,
    mesos: roundEven(mesos),
    mesos_seconds: mesosSeconds,
    potion_cost: potionCost === null ? null : roundEven(potionCost),
    potion_seconds: potionSeconds,
    estimated,
    source_install: optionalText(raw, 'install', 64),
    source_updated: optionalNumber(raw, 'updated'),
  };
  return { run_id: runId(run), ...run };
}

/** A stored line with the overlay's own rates, as every read returns it. */
export function runView(run: Run & { received_at: string }) {
  const { source_install: _install, source_updated: _updated, log_date, received_at, ...rest } = run;
  const expRate = run.seconds ? run.exp / run.seconds * 3600 : null;
  const mesosRate = run.mesos_seconds ? run.mesos / run.mesos_seconds * 3600 : null;
  const potionSeconds = run.potion_seconds ?? run.seconds;
  const netRate = run.potion_cost !== null && mesosRate !== null && potionSeconds
    ? mesosRate - run.potion_cost / potionSeconds * 3600 : null;
  const rate = (value: number | null) => value === null ? null : roundTenth(value);
  return {
    ...rest, date: log_date, exp_per_hour: rate(expRate), mesos_per_hour: rate(mesosRate), net_per_hour: rate(netRate), received_at,
  };
}

export type MapTotals = {
  map: string; runs: number; total_seconds: number; total_exp: number; total_mesos: number; best: number | null; last_date: string;
};

/** Per-map figures: the best single line, and an average weighted by time. */
export function mapView({ best, ...totals }: MapTotals) {
  return {
    ...totals,
    total_seconds: roundTenth(totals.total_seconds),
    best_exp_per_hour: best === null ? null : roundTenth(best),
    avg_exp_per_hour: totals.total_seconds ? roundTenth(totals.total_exp / totals.total_seconds * 3600) : null,
  };
}
