import type { ActionContext, UserId } from '@cozy/app';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isDate, isObject, mapView, normalizeRun, RunError, runView, sha256, type MapTotals, type Run } from './runs.ts';

type Database = ActionContext['db'];
type StoredRun = Omit<Run, 'estimated'> & { estimated: number; account_id: string; received_at: string };
type Account = { id: string; label: string; token_hash: string; token_prefix: string; created_at: string; revoked_at: string | null };
/** The account a telemetry token opens, and the person it belongs to. */
export type Bridge = { id: string; label: string; owner: UserId };

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfter?: number) { super(message); }
}

// Small enough for a full batch to fit 10 ms of CPU. The shipper sends as many.
export const maxRuns = 50;
export const maxAccounts = 10;
const exportPage = 200;
/** As many of the newest lines as the shared API summarizes. */
const summaryRuns = 5000;
const ingestsPerMinute = 60;

export const schema = `
  CREATE TABLE maple_accounts (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    label TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT
  );
  CREATE INDEX maple_accounts_owner ON maple_accounts (owner_user_id, created_at);
  CREATE TABLE maple_exp_runs (
    account_id TEXT NOT NULL REFERENCES maple_accounts (id) ON DELETE CASCADE,
    run_id TEXT NOT NULL,
    producer TEXT NOT NULL DEFAULT 'exp',
    log_date TEXT NOT NULL,
    map TEXT NOT NULL,
    map_read TEXT,
    level INTEGER,
    class TEXT,
    party INTEGER,
    exp INTEGER NOT NULL,
    seconds REAL NOT NULL,
    mesos INTEGER NOT NULL DEFAULT 0,
    mesos_seconds REAL NOT NULL DEFAULT 0,
    potion_cost INTEGER,
    potion_seconds REAL,
    estimated INTEGER NOT NULL DEFAULT 0 CHECK (estimated IN (0, 1)),
    source_install TEXT,
    source_updated REAL,
    received_at TEXT NOT NULL,
    PRIMARY KEY (account_id, run_id)
  ) WITHOUT ROWID;
  CREATE INDEX maple_exp_runs_date ON maple_exp_runs (account_id, log_date DESC, received_at DESC);
`;

const runColumns = ['run_id', 'log_date', 'map', 'map_read', 'level', 'class', 'party', 'exp', 'seconds', 'mesos',
  'mesos_seconds', 'potion_cost', 'potion_seconds', 'estimated', 'source_install', 'source_updated'] as const;
const upsertRun = `INSERT INTO maple_exp_runs (account_id, received_at, ${runColumns.join(', ')})
  VALUES (?, ?, ${runColumns.map(() => '?').join(', ')}) ON CONFLICT (account_id, run_id) DO UPDATE SET
  received_at = excluded.received_at, ${runColumns.slice(1).map((name) => `${name} = excluded.${name}`).join(', ')}`;
/** Every read of runs goes through this, so it can only reach the signed-in person's accounts. */
const ownedRuns = 'FROM maple_exp_runs WHERE account_id IN (SELECT id FROM maple_accounts WHERE owner_user_id = ?)';

const cleanLabel = (value: unknown) => {
  if (value !== undefined && value !== null && typeof value !== 'string') throw new ApiError('label must be a string', 422);
  return [...(value ?? '').trim()].slice(0, 80).join('') || 'maple';
};
const decode = ({ account_id: _account, estimated, ...run }: StoredRun) => ({ ...run, estimated: estimated === 1 });

function mintToken() {
  const token = `ccm_${randomBytes(32).toString('base64url')}`;
  return { token, hash: sha256(token), prefix: token.slice(0, 12) };
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hash = /^[0-9a-f]{64}$/;
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value);

/** Postgres sends microseconds and an offset. Both sides of a comparison here are UTC milliseconds. */
function timestamp(value: unknown) {
  if (!matches(value, /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/) || Number.isNaN(Date.parse(value))) {
    throw new RunError('a timestamp is invalid');
  }
  return new Date(value).toISOString();
}

/** An unknown column must stop an import rather than disappear. */
function onlyColumns(row: Record<string, unknown>, columns: ReadonlySet<string>) {
  for (const name of Object.keys(row)) if (!columns.has(name)) throw new RunError('a column is unknown');
}

const accountColumns = new Set(['id', 'label', 'token_hash', 'token_prefix', 'owner_user_id', 'created_at', 'revoked_at']);
const importColumns = new Set<string>(['id', 'user_id', 'producer', 'received_at', ...runColumns]);

function importedAccount(raw: unknown, owner: UserId): Account {
  if (!isObject(raw)) throw new RunError('a row must be an object');
  onlyColumns(raw, accountColumns);
  const { id, label, token_hash, token_prefix, owner_user_id = null, created_at, revoked_at = null } = raw;
  // Accounts made by open onboarding never had an owner. The operator names one in X-Migration-User.
  if (owner_user_id !== null && owner_user_id !== owner) throw new RunError('the account belongs to someone else');
  if (!matches(id, uuid) || typeof label !== 'string' || !matches(token_hash, hash) || !matches(token_prefix, /^ccm_[\w-]{8}$/)) {
    throw new RunError('a column is invalid');
  }
  return {
    id, label, token_hash, token_prefix, created_at: timestamp(created_at), revoked_at: revoked_at === null ? null : timestamp(revoked_at),
  };
}

function importedRun(raw: unknown) {
  if (!isObject(raw)) throw new RunError('a row must be an object');
  onlyColumns(raw, importColumns);
  const { user_id, run_id, producer = 'exp', received_at, log_date, source_install, source_updated, ...entry } = raw;
  if (!matches(user_id, uuid) || !matches(run_id, hash) || producer !== 'exp' || !matches(log_date, /./) || !isDate(log_date)) {
    throw new RunError('a column is invalid');
  }
  const run = normalizeRun({ ...entry, date: log_date, install: source_install, updated: source_updated });
  return { account: user_id, received: timestamp(received_at), run: { ...run, run_id } };
}

function importRows<T>(tables: Record<string, unknown>, name: string, most: number, read: (row: unknown) => T): T[] {
  const rows = tables[name] ?? [];
  if (!Array.isArray(rows) || rows.length > most) throw new ApiError(`${name} must be a list of at most ${most} rows.`, 422);
  return rows.map((row, index) => {
    try {
      return read(row);
    } catch (error) {
      if (error instanceof RunError) throw new ApiError(`${name}[${index}]: ${error.message}.`, 422);
      throw error;
    }
  });
}

/** Carries a dry run's answer out of the transaction it rolls back. */
class DryRun<T> extends Error {
  constructor(readonly result: T) { super('dry run'); }
}

export class MapleStore {
  readonly #ingests = new Map<string, number[]>();

  constructor(private readonly db: Database) {}

  /** The only lookup without an owner: the token is what identifies one. */
  bridge(token: string): Bridge | null {
    const wanted = sha256(token);
    const [row] = this.db.query<{ id: string; label: string; owner_user_id: UserId; token_hash: string }>(
      'SELECT id, label, owner_user_id, token_hash FROM maple_accounts WHERE token_hash = ? AND revoked_at IS NULL', wanted).toArray();
    return row && timingSafeEqual(Buffer.from(row.token_hash), Buffer.from(wanted))
      ? { id: row.id, label: row.label, owner: row.owner_user_id } : null;
  }

  /** In memory, so a restart clears it. */
  limitIngest(account: string, now: number) {
    const recent = (this.#ingests.get(account) ?? []).filter((time) => time > now - 60_000);
    if (recent.length >= ingestsPerMinute) {
      throw new ApiError('Too many uploads. Try again shortly.', 429, Math.ceil((recent[0] + 60_000 - now) / 1000));
    }
    this.#ingests.set(account, [...recent, now]);
  }

  #save(account: string, received: string, run: Run, condition = '') {
    const values = runColumns.map((name) => typeof run[name] === 'boolean' ? Number(run[name]) : run[name]);
    return this.db.query(`${upsertRun}${condition} RETURNING 1 AS saved`, account, received, ...values).toArray().length;
  }

  /** Bad entries are reported by index and store nothing. The rest replace the totals of the same log line. */
  ingest(account: string, body: unknown, now: number) {
    const runs = isObject(body) ? body.runs : null;
    if (!Array.isArray(runs) || runs.length > maxRuns) throw new ApiError(`runs must be a list of at most ${maxRuns} entries.`, 422);
    const received = new Date(now).toISOString();
    const accepted: string[] = [];
    const rejected: { index: number; error: string }[] = [];
    this.db.transaction(() => {
      for (const [index, raw] of runs.entries()) {
        try {
          const run = normalizeRun(raw);
          this.#save(account, received, run);
          accepted.push(run.run_id);
        } catch (error) {
          if (!(error instanceof RunError)) throw error;
          rejected.push({ index, error: error.message });
        }
      }
    });
    return { accepted, rejected };
  }

  runs(owner: UserId, { account, limit, map, level }: { account?: string; limit: number; map: string | null; level: number | null }) {
    const filters: [string, string | number | null | undefined][] = [['account_id', account], ['map', map], ['level', level]];
    const used = filters.filter((filter): filter is [string, string | number] => filter[1] !== null && filter[1] !== undefined);
    return this.db.query<StoredRun>(
      `SELECT * ${ownedRuns}${used.map(([name]) => ` AND ${name} = ?`).join('')} ORDER BY log_date DESC, received_at DESC, run_id LIMIT ?`,
      owner, ...used.map(([, value]) => value), limit,
    ).toArray().map((row) => {
      const { producer: _producer, ...run } = decode(row) as ReturnType<typeof decode> & { producer: string };
      return runView(run);
    });
  }

  /** Per-map totals, best rate first. */
  summary(owner: UserId, { account, level }: { account?: string; level: number | null }) {
    const only = `${account === undefined ? '' : ' AND account_id = ?'}${level === null ? '' : ' AND level = ?'}`;
    const bindings = [owner, ...(account === undefined ? [] : [account]), ...(level === null ? [] : [level])];
    const maps = this.db.query<MapTotals>(
      `SELECT map, count(*) AS runs, sum(seconds) AS total_seconds, sum(exp) AS total_exp, sum(mesos) AS total_mesos,
        max(exp / nullif(seconds, 0) * 3600) AS best, max(log_date) AS last_date
      FROM (SELECT map, exp, mesos, seconds, log_date ${ownedRuns}${only} ORDER BY log_date DESC LIMIT ${summaryRuns})
      GROUP BY map ORDER BY coalesce(best, 0) DESC, map`, ...bindings).toArray();
    return { maps: maps.map(mapView) };
  }

  accounts(owner: UserId) {
    return this.db.query<Omit<Account, 'token_hash'>>(
      'SELECT id, label, token_prefix, created_at, revoked_at FROM maple_accounts WHERE owner_user_id = ? ORDER BY created_at, id', owner).toArray();
  }

  createAccount(owner: UserId, body: unknown, now: number) {
    if (!isObject(body)) throw new ApiError('Send a JSON object.', 422);
    const label = cleanLabel(body.label);
    if (this.accounts(owner).length >= maxAccounts) {
      throw new ApiError(`You have ${maxAccounts} tokens. Delete one or replace its key.`, 409);
    }
    const id = crypto.randomUUID();
    const { token, hash: tokenHash, prefix } = mintToken();
    this.db.query('INSERT INTO maple_accounts (id, owner_user_id, label, token_hash, token_prefix, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      id, owner, label, tokenHash, prefix, new Date(now).toISOString());
    return { id, label, token, token_prefix: prefix };
  }

  /** Issues a new token for the same history, and stops the old one at once. It also reopens a revoked account. */
  rotate(owner: UserId, id: string) {
    const { token, hash: tokenHash, prefix } = mintToken();
    const [row] = this.db.query<{ label: string }>(`UPDATE maple_accounts SET token_hash = ?, token_prefix = ?, revoked_at = NULL
      WHERE owner_user_id = ? AND id = ? RETURNING label`, tokenHash, prefix, owner, id).toArray();
    return row ? { id, label: row.label, token, token_prefix: prefix } : null;
  }

  revoke(owner: UserId, id: string, now: number) {
    const [row] = this.db.query<{ revoked_at: string }>(`UPDATE maple_accounts SET revoked_at = coalesce(revoked_at, ?)
      WHERE owner_user_id = ? AND id = ? RETURNING revoked_at`, new Date(now).toISOString(), owner, id).toArray();
    return row ? { id, revoked_at: row.revoked_at } : null;
  }

  /** Deletes the token and every run it sent. */
  deleteAccount(owner: UserId, id: string) {
    const rows = this.db.query('DELETE FROM maple_accounts WHERE owner_user_id = ? AND id = ? RETURNING id', owner, id).toArray();
    return rows.length ? { deleted: id } : null;
  }

  /** One person's rows as Postgres holds them, one page of runs at a time. It never writes. */
  export(owner: UserId, after: string) {
    const [account = '', run = '', ...rest] = after.split(':');
    if (after && (!uuid.test(account) || !hash.test(run) || rest.length)) throw new ApiError('Invalid after.', 400);
    const rows = this.db.query<StoredRun>(
      `SELECT * ${ownedRuns} AND (account_id, run_id) > (?, ?) ORDER BY account_id, run_id LIMIT ?`,
      owner, account, run, exportPage + 1).toArray();
    const page = rows.slice(0, exportPage);
    const last = rows.length > exportPage ? page.at(-1) : undefined;
    return {
      version: 1,
      user_id: owner,
      tables: {
        maple_accounts: this.db.query<Account & { owner_user_id: string }>(
          'SELECT * FROM maple_accounts WHERE owner_user_id = ? ORDER BY id', owner).toArray(),
        maple_exp_runs: page.map((row) => ({ user_id: row.account_id, ...decode(row) })),
      },
      next: last ? `${last.account_id}:${last.run_id}` : null,
    };
  }

  /** Writes everything or nothing. What this app already holds wins unless the import has a newer copy of a run. */
  import(owner: UserId, body: unknown, readonly: boolean) {
    if (!isObject(body) || !isObject(body.tables)) throw new ApiError('Send {"tables": {…}}.', 422);
    if (Object.keys(body.tables).some((name) => name !== 'maple_accounts' && name !== 'maple_exp_runs')) {
      throw new ApiError('A table is unknown.', 422);
    }
    const accounts = importRows(body.tables, 'maple_accounts', maxAccounts, (row) => importedAccount(row, owner));
    const runs = importRows(body.tables, 'maple_exp_runs', maxRuns, importedRun);
    try {
      return this.db.transaction(() => {
        const result = { readonly, accounts: { imported: 0, kept: 0 }, runs: { imported: 0, kept: 0 } };
        const owned = new Set(this.accounts(owner).map(({ id }) => id));
        for (const { id, label, token_hash, token_prefix, created_at, revoked_at } of accounts) {
          if (owned.has(id)) {
            result.accounts.kept += 1;
            continue;
          }
          this.db.query(`INSERT INTO maple_accounts (id, owner_user_id, label, token_hash, token_prefix, created_at, revoked_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`, id, owner, label, token_hash, token_prefix, created_at, revoked_at);
          owned.add(id);
          result.accounts.imported += 1;
        }
        for (const { account, received, run } of runs) {
          if (!owned.has(account)) throw new ApiError('Import the account of every run first.', 409);
          const saved = this.#save(account, received, run, ' WHERE excluded.received_at > maple_exp_runs.received_at');
          result.runs[saved ? 'imported' : 'kept'] += 1;
        }
        if (readonly) throw new DryRun(result);
        return result;
      });
    } catch (error) {
      if (error instanceof DryRun) return error.result;
      if (error instanceof Error && /constraint failed/i.test(error.message)) {
        throw new ApiError('An account or token already belongs to someone else. Nothing was changed.', 409);
      }
      throw error;
    }
  }
}
