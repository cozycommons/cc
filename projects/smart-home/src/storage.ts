import type { ActionContext, UserId } from '@cozy/app';
import { z } from 'zod';
import {
  assertReplay, commandLifetime, commandSource, commandStatus, commandView, settle, setupMessage,
  type Command, type Intent, type Sync,
} from './commands.ts';
import {
  applyPins, at, defaultLayout, hashToken, HomeError, isObject, mergePins, mintToken, RateLimiter, roomSummary,
  sameHash, stateEtag, timestamp, type Layout, type parseProfileUpdate, type Pins, type Snapshot,
} from './home.ts';

type Row = Record<string, SqlStorageValue>;
type Database = ActionContext['db'];
export interface Bridge { home: string; owner: UserId }

// owner_user_id is on every table so that every query can be limited to one account,
// and the composite keys stop a row from pointing at another account's home.
export const schema = `
  CREATE TABLE smart_home_profiles (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    layout TEXT NOT NULL CHECK (json_valid(layout)),
    device_pins TEXT NOT NULL CHECK (json_valid(device_pins)),
    ingest_token_hash TEXT UNIQUE,
    ingest_token_prefix TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (id, owner_user_id)
  );
  CREATE TABLE smart_home_snapshots (
    id TEXT PRIMARY KEY,
    home_id TEXT NOT NULL UNIQUE,
    owner_user_id TEXT NOT NULL,
    source_mode TEXT NOT NULL,
    captured_at TEXT NOT NULL,
    summary TEXT NOT NULL CHECK (json_valid(summary)),
    devices TEXT NOT NULL CHECK (json_valid(devices)),
    history TEXT NOT NULL CHECK (json_valid(history)),
    events TEXT NOT NULL CHECK (json_valid(events)),
    received_at TEXT NOT NULL,
    FOREIGN KEY (home_id, owner_user_id) REFERENCES smart_home_profiles (id, owner_user_id) ON DELETE CASCADE
  );
  CREATE TABLE smart_home_commands (
    id TEXT PRIMARY KEY,
    home_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
    source_mode TEXT NOT NULL CHECK (source_mode IN ('simulated', 'live')),
    entity_ids TEXT NOT NULL CHECK (json_array_length(entity_ids) BETWEEN 1 AND 10),
    desired TEXT NOT NULL CHECK (desired IN ('on', 'off')),
    brightness_pct INTEGER CHECK (brightness_pct BETWEEN 1 AND 100),
    client_id TEXT,
    state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'claimed', 'done', 'failed')),
    outcomes TEXT CHECK (outcomes IS NULL OR json_valid(outcomes)),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    claimed_at TEXT,
    finished_at TEXT,
    UNIQUE (home_id, idempotency_key),
    FOREIGN KEY (home_id, owner_user_id) REFERENCES smart_home_profiles (id, owner_user_id) ON DELETE CASCADE
  );
  CREATE INDEX smart_home_commands_claim ON smart_home_commands (owner_user_id, source_mode, state, expires_at);
  CREATE INDEX smart_home_commands_age ON smart_home_commands (owner_user_id, created_at);
`;

const time = z.string().transform((value, context) => {
  const parsed = timestamp(value);
  if (!parsed) context.addIssue({ code: 'custom', message: 'Invalid timestamp' });
  return parsed ?? '';
});
const id = z.guid().transform((value) => value.toLowerCase());
const object = z.record(z.string(), z.unknown());
// Strict on purpose: an unknown Supabase column must stop the import, not disappear.
const profileRow = z.strictObject({
  id, owner_user_id: id, name: z.string().min(1), layout: object, device_pins: object,
  ingest_token_hash: z.string().regex(/^[0-9a-f]{64}$/).nullable(), ingest_token_prefix: z.string().nullable(),
  created_at: time, updated_at: time,
});
const snapshotRow = z.strictObject({
  id, home_id: id, source_mode: z.string(), captured_at: time, summary: object, devices: z.array(object),
  history: z.array(z.unknown()), events: z.array(z.unknown()), received_at: time,
});
const commandRow = z.strictObject({
  id, home_id: id, idempotency_key: z.string().min(1), source_mode: z.enum(['simulated', 'live']),
  entity_ids: z.array(z.string()).min(1).max(10), desired: z.enum(['on', 'off']),
  brightness_pct: z.number().int().min(1).max(100).nullable(), client_id: z.string().nullable(),
  state: z.enum(['queued', 'claimed', 'done', 'failed']), outcomes: z.record(z.string(), z.string()).nullable(),
  created_at: time, expires_at: time, claimed_at: time.nullable(), finished_at: time.nullable(),
});
const importBody = z.strictObject({
  version: z.literal(1).optional(),
  replace: z.boolean().default(false),
  tables: z.strictObject({
    smart_home_profiles: z.array(profileRow).length(1),
    smart_home_snapshots: z.array(snapshotRow).max(1),
    smart_home_commands: z.array(commandRow),
  }),
});

const snapshotColumns = 'source_mode, captured_at, summary, devices, history, events, received_at';
const commandColumns = `id, idempotency_key, source_mode, entity_ids, desired, brightness_pct, client_id, state,
  outcomes, created_at, expires_at, claimed_at, finished_at`;
const jsonColumns = new Set(['layout', 'device_pins', 'summary', 'devices', 'history', 'events', 'entity_ids', 'outcomes']);

function decode<T>(row: Row): T {
  return Object.fromEntries(Object.entries(row).map(([key, value]) =>
    [key, jsonColumns.has(key) && typeof value === 'string' ? JSON.parse(value) : value])) as T;
}

const progress = { queued: 0, claimed: 1, done: 2, failed: 2 };
/** Postgres may return an object's keys in another order. */
const comparable = (value: unknown) => JSON.stringify(isObject(value) ? Object.entries(value).sort() : value);

/** Whether importing `next` over `stored` would undo progress, such as making a finished command claimable again. */
function commandConflicts(stored: Command, next: Command) {
  const differs = (key: keyof Command) => comparable(stored[key]) !== comparable(next[key]);
  const [was, becomes] = [progress[stored.state], progress[next.state]];
  return was > becomes || (was === becomes && differs('state')) || stored.expires_at < next.expires_at ||
    (['idempotency_key', 'source_mode', 'entity_ids', 'desired', 'brightness_pct', 'client_id', 'created_at'] as const).some(differs) ||
    (['outcomes', 'claimed_at', 'finished_at'] as const).some((key) => stored[key] !== null && differs(key));
}

interface Profile {
  id: string; name: string; layout: Partial<Layout>; device_pins: Pins;
  ingest_token_prefix: string | null; revision: number; updated_at: string;
}

/** Every method takes the owner first, and every statement is limited to that owner. */
export class HomeStore {
  readonly #limits = new RateLimiter();

  constructor(private readonly db: Database) {}

  #rows<T>(sql: string, ...bindings: SqlStorageValue[]) {
    return this.db.query<Row>(sql, ...bindings).toArray().map((row) => decode<T>(row));
  }

  #profile(owner: UserId): Profile | undefined {
    return this.#rows<Profile>(`SELECT id, name, layout, device_pins, ingest_token_prefix, revision, updated_at
      FROM smart_home_profiles WHERE owner_user_id = ?`, owner)[0];
  }

  #ensureProfile(owner: UserId, now: number): Profile {
    const existing = this.#profile(owner);
    if (existing) return existing;
    this.db.query(`INSERT INTO smart_home_profiles
      (id, owner_user_id, name, layout, device_pins, created_at, updated_at) VALUES (?, ?, 'My Home', ?, '{}', ?, ?)`,
    crypto.randomUUID(), owner, JSON.stringify(defaultLayout), at(now), at(now));
    const created = this.#profile(owner);
    if (!created) throw new Error('Could not create home profile.');
    return created;
  }

  #snapshot(owner: UserId): Snapshot | null {
    return this.#rows<Snapshot>(
      `SELECT ${snapshotColumns} FROM smart_home_snapshots WHERE owner_user_id = ?`, owner)[0] ?? null;
  }

  state(owner: UserId, now: number) {
    return this.db.transaction(() => {
      const profile = this.#ensureProfile(owner, now);
      const snapshot = applyPins(this.#snapshot(owner), profile.device_pins);
      return {
        etag: stateEtag([profile.id, profile.revision, profile.updated_at, snapshot?.received_at, snapshot?.captured_at]),
        payload: {
          profile: {
            id: profile.id,
            name: profile.name,
            layout: profile.layout.rooms?.length ? profile.layout : defaultLayout,
            device_pins: profile.device_pins,
            has_ingest_token: Boolean(profile.ingest_token_prefix),
            ingest_token_prefix: profile.ingest_token_prefix,
          },
          snapshot,
          room_summary: roomSummary(snapshot),
        },
      };
    });
  }

  updateProfile(owner: UserId, changes: ReturnType<typeof parseProfileUpdate>, now: number) {
    this.db.transaction(() => {
      const profile = this.#ensureProfile(owner, now);
      this.db.query(`UPDATE smart_home_profiles
        SET name = ?, layout = ?, device_pins = ?, updated_at = ?, revision = revision + 1 WHERE owner_user_id = ?`,
      changes.name ?? profile.name, JSON.stringify(changes.layout ?? profile.layout),
      JSON.stringify(mergePins(profile.device_pins, changes.pins ?? {})), at(now), owner);
    });
    return this.state(owner, now);
  }

  rotateToken(owner: UserId, now: number) {
    const token = mintToken();
    this.#setToken(owner, hashToken(token), token.slice(0, 12), now);
    return { token, token_prefix: token.slice(0, 12) };
  }

  revokeToken(owner: UserId, now: number) {
    this.#setToken(owner, null, null, now);
    return { revoked: true };
  }

  #setToken(owner: UserId, hash: string | null, prefix: string | null, now: number) {
    this.db.transaction(() => {
      this.#ensureProfile(owner, now);
      this.db.query(`UPDATE smart_home_profiles SET ingest_token_hash = ?, ingest_token_prefix = ?, updated_at = ?,
        revision = revision + 1 WHERE owner_user_id = ?`, hash, prefix, at(now), owner);
    });
  }

  /** The only lookup without an owner: the token's hash is what identifies one. */
  bridge(token: string): Bridge | null {
    const wanted = hashToken(token);
    const [row] = this.#rows<{ id: string; owner_user_id: UserId; ingest_token_hash: string }>(
      'SELECT id, owner_user_id, ingest_token_hash FROM smart_home_profiles WHERE ingest_token_hash = ?', wanted);
    return row && sameHash(row.ingest_token_hash, wanted) ? { home: row.id, owner: row.owner_user_id } : null;
  }

  limit(bucket: 'ingest' | 'sync' | 'command', owner: UserId, now: number) {
    const retry = this.#limits.take(`${bucket}:${owner}`, { ingest: 120, sync: 60, command: 6 }[bucket], now);
    if (retry === null) return;
    throw new HomeError(bucket === 'command'
      ? `Command rate limit exceeded. Retry in ${retry} seconds.`
      : 'Bridge rate limit exceeded.', 429, 'rate_limited', retry);
  }

  ingest({ home, owner }: Bridge, snapshot: Omit<Snapshot, 'received_at'>, now: number) {
    this.db.transaction(() => {
      this.#saveSnapshot(crypto.randomUUID(), home, owner, { ...snapshot, received_at: at(now) });
      this.db.query('UPDATE smart_home_profiles SET revision = revision + 1 WHERE owner_user_id = ?', owner);
    });
    return {
      ok: true, home_id: home, source_mode: snapshot.source_mode, devices: snapshot.devices.length, received_at: at(now),
    };
  }

  #saveSnapshot(rowId: string, home: string, owner: UserId, row: Snapshot) {
    this.db.query(`INSERT INTO smart_home_snapshots (id, home_id, owner_user_id, ${snapshotColumns})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (home_id) DO UPDATE SET source_mode = excluded.source_mode,
      captured_at = excluded.captured_at, summary = excluded.summary, devices = excluded.devices,
      history = excluded.history, events = excluded.events, received_at = excluded.received_at
      WHERE owner_user_id = excluded.owner_user_id`, rowId, home, owner, row.source_mode, row.captured_at,
    JSON.stringify(row.summary), JSON.stringify(row.devices), JSON.stringify(row.history), JSON.stringify(row.events),
    row.received_at);
  }

  /** What an agent may read. It never creates a home. */
  home(owner: UserId) {
    const profile = this.#profile(owner);
    const snapshot = this.#snapshot(owner);
    return {
      home: profile ? { name: profile.name } : null,
      snapshot: snapshot && {
        source_mode: snapshot.source_mode, received_at: snapshot.received_at, devices: snapshot.devices,
      },
    };
  }

  #command(owner: UserId, column: 'id' | 'idempotency_key', value: string): Command | undefined {
    return this.#rows<Command>(
      `SELECT ${commandColumns} FROM smart_home_commands WHERE owner_user_id = ? AND ${column} = ?`, owner, value)[0];
  }

  commands(owner: UserId, now: number) {
    return this.#rows<Command>(`SELECT ${commandColumns} FROM smart_home_commands
      WHERE owner_user_id = ? ORDER BY created_at DESC, id LIMIT 50`, owner).map((row) => commandView(row, now));
  }

  command(owner: UserId, commandId: string, now: number) {
    const row = this.#command(owner, 'id', commandId);
    return row ? commandView(row, now) : null;
  }

  enqueue(owner: UserId, intent: Intent, now: number) {
    const profile = this.#profile(owner);
    if (!profile) throw new HomeError(setupMessage, 409, 'setup_required');
    const previous = this.#command(owner, 'idempotency_key', intent.idempotency_key);
    if (previous) {
      assertReplay(previous, intent, now);
      return { command: commandView(previous, now), replayed: true };
    }
    this.limit('command', owner, now);
    return this.db.transaction(() => {
      this.db.query('DELETE FROM smart_home_commands WHERE owner_user_id = ? AND created_at < ?',
        owner, at(now - 30 * 86_400_000));
      const mode = commandSource(this.#snapshot(owner), intent, now);
      const { pending } = this.db.query<{ pending: number }>(`SELECT count(*) AS pending FROM smart_home_commands
        WHERE owner_user_id = ? AND state = 'queued' AND expires_at > ?`, owner, at(now)).one();
      if (pending >= 5) throw new HomeError('Five commands are pending. Wait for your bridge.', 409, 'too_many_pending');
      const commandId = crypto.randomUUID();
      this.db.query(`INSERT INTO smart_home_commands (id, home_id, owner_user_id, idempotency_key, source_mode,
        entity_ids, desired, brightness_pct, client_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      commandId, profile.id, owner, intent.idempotency_key, mode, JSON.stringify(intent.entity_ids), intent.state,
      intent.brightness_pct, intent.client_id, at(now), at(now + commandLifetime));
      return { command: this.command(owner, commandId, now), replayed: false };
    });
  }

  /** Expires a queued command. The row stays, so its idempotency key cannot run again. */
  cancel(owner: UserId, commandId: string, now: number) {
    const row = this.#command(owner, 'id', commandId);
    if (!row) return null;
    if (row.state !== 'queued') {
      throw row.state === 'claimed'
        ? new HomeError('Your bridge already has this command. Check the device.', 409, 'already_claimed')
        : new HomeError('This command already finished.', 409, 'already_finished');
    }
    this.db.query(`UPDATE smart_home_commands SET expires_at = min(expires_at, ?)
      WHERE owner_user_id = ? AND id = ? AND state = 'queued'`, at(now), owner, commandId);
    return this.command(owner, commandId, now);
  }

  sync({ owner }: Bridge, { mode, results }: Sync, now: number) {
    return this.db.transaction(() => {
      for (const result of results) {
        const row = this.#command(owner, 'id', result.id.toLowerCase());
        if (!row || row.state !== 'claimed' || row.source_mode !== mode || commandStatus(row, now) === 'unconfirmed') continue;
        const { state, outcomes } = settle(row, result.outcomes);
        this.db.query(`UPDATE smart_home_commands SET state = ?, outcomes = ?, finished_at = ?
          WHERE owner_user_id = ? AND id = ?`, state, JSON.stringify(outcomes), at(now), owner, row.id);
      }
      const queued = this.#rows<Command>(`SELECT ${commandColumns} FROM smart_home_commands
        WHERE owner_user_id = ? AND source_mode = ? AND state = 'queued' AND expires_at > ?
        ORDER BY created_at, rowid`, owner, mode, at(now));
      for (const row of queued) {
        this.db.query(`UPDATE smart_home_commands SET state = 'claimed', claimed_at = ?
          WHERE owner_user_id = ? AND id = ?`, at(now), owner, row.id);
      }
      return {
        commands: queued.map((row) => ({
          id: row.id, entity_ids: row.entity_ids, state: row.desired, brightness_pct: row.brightness_pct,
        })),
      };
    });
  }

  /** One account's rows in the shape Supabase stores them. The import reads the same shape. */
  export(owner: UserId) {
    return {
      version: 1,
      tables: {
        smart_home_profiles: this.#rows(`SELECT id, owner_user_id, name, layout, device_pins, ingest_token_hash,
          ingest_token_prefix, created_at, updated_at FROM smart_home_profiles WHERE owner_user_id = ?`, owner),
        smart_home_snapshots: this.#rows(`SELECT id, home_id, ${snapshotColumns} FROM smart_home_snapshots
          WHERE owner_user_id = ?`, owner),
        smart_home_commands: this.#rows(`SELECT home_id, ${commandColumns} FROM smart_home_commands
          WHERE owner_user_id = ? ORDER BY created_at, id`, owner),
      },
    };
  }

  import(owner: UserId, raw: unknown) {
    const parsed = importBody.safeParse(raw);
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      throw new HomeError(`Invalid import at ${issue?.path.join('.') || 'body'}.`);
    }
    const { tables, replace } = parsed.data;
    const [profile] = tables.smart_home_profiles;
    const { smart_home_snapshots: snapshots, smart_home_commands: commands } = tables;
    if (profile.owner_user_id !== owner || [...snapshots, ...commands].some((row) => row.home_id !== profile.id)) {
      throw new HomeError('Every row must belong to X-Migration-User.');
    }
    const incoming = { profile, snapshot: snapshots[0], commands };
    try {
      this.db.transaction(() => {
        const current = this.#profile(owner);
        if (current && !replace && this.#hasNewerData(owner, current, incoming)) {
          throw new HomeError('This account already has different or newer data. Send replace: true to overwrite it.', 409, 'data_conflict');
        }
        this.db.query('DELETE FROM smart_home_commands WHERE owner_user_id = ?', owner);
        this.db.query('DELETE FROM smart_home_snapshots WHERE owner_user_id = ?', owner);
        this.db.query('DELETE FROM smart_home_profiles WHERE owner_user_id = ?', owner);
        this.db.query(`INSERT INTO smart_home_profiles (id, owner_user_id, name, layout, device_pins,
          ingest_token_hash, ingest_token_prefix, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        profile.id, owner, profile.name, JSON.stringify(profile.layout), JSON.stringify(profile.device_pins),
        profile.ingest_token_hash, profile.ingest_token_prefix, (current?.revision ?? 0) + 1,
        profile.created_at, profile.updated_at);
        for (const row of snapshots) this.#saveSnapshot(row.id, profile.id, owner, row);
        for (const row of commands) {
          this.db.query(`INSERT INTO smart_home_commands (home_id, owner_user_id, ${commandColumns})
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, profile.id, owner, row.id, row.idempotency_key,
          row.source_mode, JSON.stringify(row.entity_ids), row.desired, row.brightness_pct, row.client_id, row.state,
          row.outcomes && JSON.stringify(row.outcomes), row.created_at, row.expires_at, row.claimed_at, row.finished_at);
        }
      });
    } catch (error) {
      // An ID, key or token hash that another account already holds.
      if (error instanceof Error && /constraint failed/i.test(error.message)) {
        throw new HomeError('An imported row conflicts with stored data. Nothing was changed.', 409, 'data_conflict');
      }
      throw error;
    }
    return { ok: true, profiles: 1, snapshots: snapshots.length, commands: commands.length };
  }

  #hasNewerData(owner: UserId, current: Profile, incoming: {
    profile: z.infer<typeof profileRow>; snapshot?: z.infer<typeof snapshotRow>; commands: z.infer<typeof commandRow>[];
  }) {
    const { profiles: [stored], snapshot, commands } = this.#stored(owner);
    if (current.id !== incoming.profile.id) {
      const untouched = !stored.ingest_token_hash && !snapshot && !commands.length && current.name === 'My Home' &&
        !Object.keys(current.device_pins).length && JSON.stringify(current.layout) === JSON.stringify(defaultLayout);
      return !untouched;
    }
    const offered = new Map(incoming.commands.map((row) => [row.id, row]));
    return current.updated_at > incoming.profile.updated_at ||
      Boolean(snapshot && snapshot.received_at > (incoming.snapshot?.received_at ?? '')) ||
      commands.some((row) => {
        const next = offered.get(row.id);
        return !next || commandConflicts(row, next);
      });
  }

  #stored(owner: UserId) {
    return {
      profiles: this.#rows<{ ingest_token_hash: string | null }>(
        'SELECT ingest_token_hash FROM smart_home_profiles WHERE owner_user_id = ?', owner),
      snapshot: this.#snapshot(owner),
      commands: this.#rows<Command>(`SELECT ${commandColumns} FROM smart_home_commands WHERE owner_user_id = ?`, owner),
    };
  }
}
