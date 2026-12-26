// `events.seq` is the time an event came in, in milliseconds, times 1000. So the primary key also finds a day, an
// hour or the oldest rows, and no second index has to be paid for on every write.
export const SCHEMA = `
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    at INTEGER NOT NULL,
    verified INTEGER NOT NULL,
    player TEXT,
    app TEXT NOT NULL,
    surface TEXT NOT NULL,
    name TEXT NOT NULL,
    build TEXT,
    outcome TEXT NOT NULL,
    duration INTEGER,
    weight INTEGER NOT NULL,
    body TEXT NOT NULL
  );
  CREATE TABLE incidents (
    seq INTEGER PRIMARY KEY,
    trace_prefix TEXT NOT NULL,
    body TEXT NOT NULL
  );
  CREATE INDEX incidents_by_trace ON incidents (trace_prefix);
  CREATE TABLE issues (
    n INTEGER PRIMARY KEY AUTOINCREMENT,
    fingerprint TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    app TEXT NOT NULL,
    surface TEXT NOT NULL,
    stage TEXT NOT NULL,
    error_class TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    severity TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    first_seen_sha TEXT,
    last_seen_sha TEXT,
    last_good TEXT,
    resolved_at INTEGER,
    resolved_sha TEXT,
    reopened_count INTEGER NOT NULL,
    affected_pseudonyms TEXT NOT NULL,
    event_count INTEGER NOT NULL,
    impact_score INTEGER NOT NULL,
    sample_traces TEXT NOT NULL,
    recent TEXT NOT NULL
  );
  CREATE TABLE rollups_hourly (
    hour INTEGER NOT NULL,
    app TEXT NOT NULL,
    surface TEXT NOT NULL,
    name TEXT NOT NULL,
    verified INTEGER NOT NULL,
    launches INTEGER NOT NULL,
    samples INTEGER NOT NULL,
    buckets TEXT NOT NULL,
    cache_hit INTEGER NOT NULL,
    cache_partial INTEGER NOT NULL,
    cache_miss INTEGER NOT NULL,
    cache_evicted INTEGER NOT NULL,
    reloads INTEGER NOT NULL,
    rage_reloads INTEGER NOT NULL,
    stuck INTEGER NOT NULL,
    errors INTEGER NOT NULL,
    PRIMARY KEY (hour, app, surface, name, verified)
  ) WITHOUT ROWID;
  CREATE TABLE daily_caps (
    day TEXT PRIMARY KEY,
    row_writes INTEGER NOT NULL,
    accepted INTEGER NOT NULL,
    successes INTEGER NOT NULL,
    issues_opened INTEGER NOT NULL,
    dropped TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE snapshot_cache (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    etag TEXT NOT NULL,
    built_at INTEGER NOT NULL,
    through_seq INTEGER NOT NULL,
    body TEXT NOT NULL
  );
  CREATE TABLE builds (
    n INTEGER PRIMARY KEY,
    sha TEXT NOT NULL UNIQUE,
    first_seen_at INTEGER NOT NULL
  );
`;
