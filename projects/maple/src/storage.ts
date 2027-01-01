import type { ActionContext, UserId } from '@cozy/app';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isDate, isObject, mapView, normalizeRun, RunError, runView, sha256, type MapTotals, type Run } from './runs.ts';

type Database = ActionContext['db'];
type StoredRun = Omit<Run, 'estimated'> & { estimated: number; account_id: string; owner_user_id: string; producer: string; received_at: string };
type Account = { id: string; label: string; token_hash: string; token_prefix: string; created_at: string; revoked_at: string | null };
/** The account a telemetry token opens, and the person it belongs to. */
export type Bridge = { id: string; label: string; owner: UserId };
/** Whose runs to read: a person's, or one account's after `bridge` has shown it to be theirs. */
export type Scope = { owner: UserId } | { account: string };
type Usage = { stored_runs: number; day: string; changed_runs: number; token_changes: number };

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly extra: { retryAfter?: number; code?: string } = {}) { super(message); }
}

// Small enough for a full batch to fit 10 ms of CPU. The shipper sends as many.
export const maxRuns = 50;
export const maxAccounts = 10;
const exportPage = 200;
export const deleteBatch = 250;
// How many of the newest lines a filter and a summary look at, and how many maps a summary lists.
export const searchedRuns = 5000;
export const summaryRuns = 2000;
export const summaryMaps = 200;
const ingestsPerMinute = 60;
// All apps share 100,000 written rows a day, and a run costs one in the table and one in each index. Nobody can use them
// up alone, even by filling a day's budget and deleting everything they have stored.
export const maxStored = 20_000;
export const dailyRuns = 5000;
export const dailyTokens = 100;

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
    owner_user_id TEXT NOT NULL,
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
  CREATE INDEX maple_exp_runs_owner ON maple_exp_runs
    (owner_user_id, log_date DESC, received_at DESC, run_id, map, level, exp, seconds, mesos);
  CREATE INDEX maple_exp_runs_account ON maple_exp_runs
    (account_id, log_date DESC, received_at DESC, run_id, map, level, exp, seconds, mesos);
  CREATE TABLE maple_usage (
    owner_user_id TEXT PRIMARY KEY,
    stored_runs INTEGER NOT NULL,
    day TEXT NOT NULL,
    changed_runs INTEGER NOT NULL,
    token_changes INTEGER NOT NULL
  ) WITHOUT ROWID;
`;

const runColumns = ['run_id', 'log_date', 'map', 'map_read', 'level', 'class', 'party', 'exp', 'seconds', 'mesos',
  'mesos_seconds', 'potion_cost', 'potion_seconds', 'estimated', 'source_install', 'source_updated'] as const;
const totals = runColumns.slice(1);
const upsertRun = `INSERT INTO maple_exp_runs (account_id, owner_user_id, received_at, ${runColumns.join(', ')})
  VALUES (?, ?, ?, ${runColumns.map(() => '?').join(', ')}) ON CONFLICT (account_id, run_id) DO UPDATE SET
  received_at = excluded.received_at, ${totals.map((name) => `${name} = excluded.${name}`).join(', ')}`;
/** Sending the same line again must cost no write. */
const ifChanged = ` WHERE ${totals.map((name) => `maple_exp_runs.${name} IS NOT excluded.${name}`).join(' OR ')}`;
const ifNewer = ' WHERE excluded.received_at > maple_exp_runs.received_at';

const newestFirst = 'ORDER BY log_date DESC, received_at DESC, run_id';
/** The newest lines in scope, read from an index that holds every column a filter or a summary needs. */
const newest = (scope: Scope, lines: number) => ({
  value: 'account' in scope ? scope.account : scope.owner,
  from: `FROM (SELECT account_id, run_id, log_date, received_at, map, level, exp, seconds, mesos FROM maple_exp_runs
    WHERE ${'account' in scope ? 'account_id' : 'owner_user_id'} = ?1 ${newestFirst} LIMIT ${lines})`,
});

const cleanLabel = (value: unknown) => {
  if (value !== undefined && value !== null && typeof value !== 'string') throw new ApiError('label must be a string', 422);
  return [...(value ?? '').trim()].slice(0, 80).join('') || 'maple';
};
const decode = ({ account_id: _account, owner_user_id: _owner, estimated, ...run }: StoredRun) => ({ ...run, estimated: estimated === 1 });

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
      throw new ApiError('Too many uploads. Try again shortly.', 429, { retryAfter: Math.ceil((recent[0] + 60_000 - now) / 1000) });
    }
    this.#ingests.set(account, [...recent, now]);
  }

  #usage(owner: UserId, now: number): Usage {
    const day = new Date(now).toISOString().slice(0, 10);
    const [usage] = this.db.query<Usage>(
      'SELECT stored_runs, day, changed_runs, token_changes FROM maple_usage WHERE owner_user_id = ?', owner).toArray();
    return usage?.day === day ? usage : { stored_runs: usage?.stored_runs ?? 0, day, changed_runs: 0, token_changes: 0 };
  }

  /** Records what a transaction used. Going over a daily limit throws, which undoes the transaction. */
  #spend(owner: UserId, usage: Usage, now: number) {
    if (usage.changed_runs > dailyRuns || usage.token_changes > dailyTokens) {
      const retryAfter = Math.ceil((86_400_000 - now % 86_400_000) / 1000);
      throw new ApiError('You have reached today\'s limit. Try again tomorrow.', 429, { retryAfter, code: 'daily_limit' });
    }
    this.db.query('INSERT OR REPLACE INTO maple_usage (owner_user_id, stored_runs, day, changed_runs, token_changes) VALUES (?, ?, ?, ?, ?)',
      owner, usage.stored_runs, usage.day, usage.changed_runs, usage.token_changes);
  }

  #changeToken(owner: UserId, now: number) {
    const usage = this.#usage(owner, now);
    this.#spend(owner, { ...usage, token_changes: usage.token_changes + 1 }, now);
  }

  #changes() {
    return this.db.query<{ n: number }>('SELECT total_changes() AS n').one().n;
  }

  #stored(account: string, ids: string[]) {
    return new Set(this.db.query<{ run_id: string }>(
      'SELECT run_id FROM maple_exp_runs WHERE account_id = ? AND run_id IN (SELECT value FROM json_each(?))', account, JSON.stringify(ids),
    ).toArray().map(({ run_id }) => run_id));
  }

  #save(account: string, owner: UserId, received: string, run: Run, condition: string) {
    const values = runColumns.map((name) => typeof run[name] === 'boolean' ? Number(run[name]) : run[name]);
    this.db.query(upsertRun + condition, account, owner, received, ...values);
  }

  /** Bad entries are reported by index and store nothing. The rest replace the totals of the same log line. */
  ingest({ id: account, owner }: Bridge, body: unknown, now: number) {
    const raws = isObject(body) ? body.runs : null;
    if (!Array.isArray(raws) || raws.length > maxRuns) throw new ApiError(`runs must be a list of at most ${maxRuns} entries.`, 422);
    const received = new Date(now).toISOString();
    const accepted: string[] = [];
    const rejected: { index: number; error: string }[] = [];
    const runs: [index: number, run: Run][] = [];
    for (const [index, raw] of raws.entries()) {
      try {
        runs.push([index, normalizeRun(raw)]);
      } catch (error) {
        if (!(error instanceof RunError)) throw error;
        rejected.push({ index, error: error.message });
      }
    }
    if (runs.length) this.db.transaction(() => {
      const usage = this.#usage(owner, now);
      const stored = this.#stored(account, runs.map(([, run]) => run.run_id));
      const before = this.#changes();
      for (const [index, run] of runs) {
        if (!stored.has(run.run_id)) {
          if (usage.stored_runs >= maxStored) {
            rejected.push({ index, error: `you have ${maxStored} runs, the most allowed` });
            continue;
          }
          stored.add(run.run_id);
          usage.stored_runs += 1;
        }
        this.#save(account, owner, received, run, ifChanged);
        accepted.push(run.run_id);
      }
      const changed = this.#changes() - before;
      if (changed) this.#spend(owner, { ...usage, changed_runs: usage.changed_runs + changed }, now);
    });
    return { account_id: account, accepted, rejected: rejected.sort((a, b) => a.index - b.index) };
  }

  /** A filter looks through the newest `searchedRuns` lines. */
  runs(scope: Scope, { limit, map, level }: { limit: number; map: string | null; level: number | null }) {
    const { value, from } = newest(scope, map === null && level === null ? limit : searchedRuns);
    return this.db.query<StoredRun>(
      `SELECT runs.* FROM (SELECT account_id, run_id ${from} WHERE (?2 IS NULL OR map = ?2) AND (?3 IS NULL OR level = ?3) ${newestFirst} LIMIT ?4)
        JOIN maple_exp_runs AS runs USING (account_id, run_id) ${newestFirst}`, value, map, level, limit,
    ).toArray().map((row) => {
      const { producer: _producer, ...run } = decode(row);
      return runView(run);
    });
  }

  /** Per-map totals over the newest `summaryRuns` lines, best rate first. `truncated` says that more maps were left out. */
  summary(scope: Scope, level: number | null) {
    const { value, from } = newest(scope, summaryRuns);
    const maps = this.db.query<MapTotals>(
      `SELECT map, count(*) AS runs, sum(seconds) AS total_seconds, sum(exp) AS total_exp, sum(mesos) AS total_mesos,
        max(exp / nullif(seconds, 0) * 3600) AS best, max(log_date) AS last_date
      ${from} WHERE ?2 IS NULL OR level = ?2 GROUP BY map ORDER BY coalesce(best, 0) DESC, map LIMIT ${summaryMaps + 1}`, value, level).toArray();
    return { maps: maps.slice(0, summaryMaps).map(mapView), truncated: maps.length > summaryMaps };
  }

  accounts(owner: UserId) {
    return this.db.query<Omit<Account, 'token_hash'>>(
      'SELECT id, label, token_prefix, created_at, revoked_at FROM maple_accounts WHERE owner_user_id = ? ORDER BY created_at, id', owner).toArray();
  }

  createAccount(owner: UserId, body: unknown, now: number) {
    if (!isObject(body)) throw new ApiError('Send a JSON object.', 422);
    const label = cleanLabel(body.label);
    if (this.accounts(owner).length >= maxAccounts) {
      throw new ApiError(`You have ${maxAccounts} tokens. Delete one or replace its key.`, 409, { code: 'token_limit' });
    }
    const id = crypto.randomUUID();
    const { token, hash: tokenHash, prefix } = mintToken();
    this.db.transaction(() => {
      this.#changeToken(owner, now);
      this.db.query('INSERT INTO maple_accounts (id, owner_user_id, label, token_hash, token_prefix, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        id, owner, label, tokenHash, prefix, new Date(now).toISOString());
    });
    return { id, label, token, token_prefix: prefix };
  }

  /** Issues a new token for the same history, and stops the old one at once. It also reopens a revoked account. */
  rotate(owner: UserId, id: string, now: number) {
    const { token, hash: tokenHash, prefix } = mintToken();
    const [row] = this.db.transaction(() => {
      const rows = this.db.query<{ label: string }>(`UPDATE maple_accounts SET token_hash = ?, token_prefix = ?, revoked_at = NULL
        WHERE owner_user_id = ? AND id = ? RETURNING label`, tokenHash, prefix, owner, id).toArray();
      if (rows.length) this.#changeToken(owner, now);
      return rows;
    });
    return row ? { id, label: row.label, token, token_prefix: prefix } : null;
  }

  /** Never limited, because it stops a leaked token. A second revoke writes nothing. */
  revoke(owner: UserId, id: string, now: number) {
    this.db.query('UPDATE maple_accounts SET revoked_at = ? WHERE owner_user_id = ? AND id = ? AND revoked_at IS NULL',
      new Date(now).toISOString(), owner, id);
    const [row] = this.db.query<{ revoked_at: string }>(
      'SELECT revoked_at FROM maple_accounts WHERE owner_user_id = ? AND id = ?', owner, id).toArray();
    return row ? { id, revoked_at: row.revoked_at } : null;
  }

  /** Stops the token and deletes its runs, a batch at a time to stay within the CPU limit. Ask again until `deleted` is set. */
  deleteAccount(owner: UserId, id: string, now: number) {
    return this.db.transaction(() => {
      if (!this.revoke(owner, id, now)) return null;
      const before = this.#changes();
      this.db.query('DELETE FROM maple_exp_runs WHERE account_id = ?1 AND run_id IN (SELECT run_id FROM maple_exp_runs WHERE account_id = ?1 LIMIT ?2)',
        id, deleteBatch);
      const removed = this.#changes() - before;
      if (removed) this.db.query('UPDATE maple_usage SET stored_runs = stored_runs - ? WHERE owner_user_id = ?', removed, owner);
      if (removed === deleteBatch) return { deleted: null };
      this.db.query('DELETE FROM maple_accounts WHERE owner_user_id = ? AND id = ?', owner, id);
      return { deleted: id };
    });
  }

  /** One person's rows as Postgres holds them, one page of runs at a time. It never writes. */
  export(owner: UserId, after: string) {
    const [account = '', run = '', ...rest] = after.split(':');
    if (after && (!uuid.test(account) || !hash.test(run) || rest.length)) throw new ApiError('Invalid after.', 400);
    const rows = this.db.query<StoredRun>(
      `SELECT * FROM maple_exp_runs WHERE account_id IN (SELECT id FROM maple_accounts WHERE owner_user_id = ?)
        AND (account_id, run_id) > (?, ?) ORDER BY account_id, run_id LIMIT ?`,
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
  import(owner: UserId, body: unknown, readonly: boolean, now: number) {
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
        if (owned.size > maxAccounts) throw new ApiError(`One person can have ${maxAccounts} accounts.`, 409);
        const usage = this.#usage(owner, now);
        let inserted = 0;
        for (const { account, received, run } of runs) {
          if (!owned.has(account)) throw new ApiError('Import the account of every run first.', 409);
          const known = this.#stored(account, [run.run_id]).size;
          const before = this.#changes();
          this.#save(account, owner, received, run, ifNewer);
          result.runs[this.#changes() > before ? 'imported' : 'kept'] += 1;
          inserted += 1 - known;
        }
        if (inserted) {
          usage.stored_runs += inserted;
          if (usage.stored_runs > maxStored) throw new ApiError(`One person can have ${maxStored} runs.`, 409);
          this.#spend(owner, usage, now);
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
