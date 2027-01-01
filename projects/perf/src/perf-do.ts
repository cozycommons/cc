import { sqliteObject } from "@cozy/app/worker";
import { decodePhotoCode } from "../../../packages/cozy-perf/src/photoCode.mjs";
import {
  ISSUE_ID, SEVERITIES, dayStart, type ArchivePage, type Batch, type IngestResult, type IssueStatus, type PagerTestResult, type PagerVia, type Severity,
} from "./contract";
import { detail, fingerprintOf, newIssue, summarize, touch, type Issue } from "./issues";
import {
  NTFY_URL, RELAY_URL, signPage, PAGER, PAGES_SCHEMA, canRelay, confirmed, dueAt, failureMessage, launchOf, quietMessage, sawFailure, type Launch, type Page, type PagerEnv,
} from "./pager";
import {
  DAY, EVENT_DAYS, HOUR, MINUTE, bucketOf, bucketPercentile, burst, emptyBuckets, iso, percentile, rowsOf, sha256,
  type Priority, type Row, type Shown,
} from "./rows";
import { SCHEMA } from "./schema";
import { SLO_MS, THAW_PHASES } from "./stages";

export const LIMITS = {
  rowWritesPerDay: 40_000,
  /** Kept back for the drop counts, the summary and status changes, so those still work when events no longer do. */
  reservedWrites: 2_000,
  successesPerDay: 5_000,
  issuesPerDay: 100,
  verified: { burst: 20, perMinute: 30 },
  anonymous: { burst: 5, perMinute: 6 },
};
export type Limits = typeof LIMITS;

/** How much of the day's writes may be gone before this kind of event is turned away. */
const SHARE: Record<Priority, number> = { success: 0.7, anonymous: 0.8, notable: 0.9, fatal: 1 };
const ORDER: Priority[] = ["fatal", "notable", "anonymous", "success"];
/** More than any one event can cost, counting every index. */
const EVENT_WRITES = 10;
const SAMPLE_ONE_IN = 10;
const INCIDENT_DAYS = 90;
const ROLLUP_DAYS = 400;
const PRUNE_ROWS = 200;
const SNAPSHOT_EVERY_MS = MINUTE;
const SNAPSHOT_BYTES = 50_000;
const SAVE_COUNTS_EVERY_MS = MINUTE;
const MOST_BUCKETS = 5_000;
const MOST_TAILS = 20;
const TAIL_LIFE_MS = HOUR;
const ARCHIVE_ROWS = 1_000;
const SAMPLES_FOR_P99 = 30;
const SECOND = 1_000;
const RELOADS = { count: 2, windowMs: 2 * MINUTE };
const SERVER_ERRORS = { count: 3, windowMs: 10 * MINUTE };
/** An outbox or a ring can hold events for a while, so older ones may still come in beside a new one. */
const LATE_MS = HOUR;
const GOOD_LOADS_READ = 5_000;
/** The most events that one summary reads. A read of the whole day each minute could use up the free plan. */
const SUMMARY_EVENTS = 5_000;
const SUMMARY_BUILDS = 8;
const SUMMARY_ROUTES = 12;
const CLOSED_ISSUES = 10;
const RESOLVED_GRACE_MS = DAY;

type Counts = Record<string, number>;
interface Today { day: string; writes: number; accepted: number; successes: number; issuesOpened: number; dropped: Counts; savedDrops: number; savedAt: number }
interface Rollup {
  hour: number; app: string; surface: string; name: string; verified: number; launches: number; samples: number; buckets: number[];
  cache_hit: number; cache_partial: number; cache_miss: number; cache_evicted: number;
  reloads: number; rage_reloads: number; stuck: number; errors: number;
}
type Stored<T> = { [K in keyof T]: T[K] extends number[] ? string : T[K] };
interface Snapshot { etag: string; built_at: number; through_seq: number; body: string }

const total = (counts: Counts) => Object.values(counts).reduce((sum, count) => sum + count, 0);
const seqAt = (at: number) => at * 1000;
const parsed = <T>(rows: { body: string }[]): T[] => rows.map(({ body }) => JSON.parse(body));

interface Group { app: string; surface: string | null; name: string | null }

function apiSummary(events: Shown[]) {
  const count = (list: Shown[], stage: string) => list.filter((event) => event.stage === stage).length;
  const tally = (list: Shown[]) => ({
    slow_request: count(list, "slow_request"), server_error: count(list, "server_error"), shed_request: count(list, "shed_request"),
  });
  const requests = events.filter(({ stage }) => stage !== "fridge_thaw" && stage !== "launch_request");
  const routes = [...Map.groupBy(requests, ({ route }) => route ?? "")].map(([route, list]) => ({
    route, ...tally(list), worst_ms: Math.max(...list.map(({ duration_ms: ms }) => ms ?? 0)), last_at: list[0].at,
  }));
  const failures = (each: (typeof routes)[number]) => each.server_error + each.shed_request;
  return { ...tally(requests), routes: routes.sort((a, b) => failures(b) - failures(a) || b.worst_ms - a.worst_ms).slice(0, SUMMARY_ROUTES) };
}

function thawSummary(events: Shown[]) {
  const thaws = events.filter(({ stage }) => stage === "fridge_thaw");
  const spread = (values: number[]) => ({ p50_ms: percentile(values, 0.5), p95_ms: percentile(values, 0.95) });
  return {
    thaws: thaws.length, total: spread(thaws.flatMap(({ duration_ms: ms }) => ms ?? [])),
    phases: Object.fromEntries(THAW_PHASES.map((phase) => [phase, spread(thaws.flatMap(({ phases_ms: ms }) => ms?.[phase] ?? []))])),
  };
}

export default class PerfDO extends sqliteObject<PagerEnv>({ schema: SCHEMA, migrations: [PAGES_SCHEMA, "ALTER TABLE pages ADD COLUMN delivery_error TEXT;"] }) {
  protected limits: Limits = LIMITS;
  private counts: Today | null = null;
  private buckets = new Map<string, { tokens: number; at: number }>();
  private unsaved: Snapshot | null = null;

  protected now() { return Date.now(); }

  async ingest(batch: Batch): Promise<IngestResult> {
    const now = this.now();
    const today = this.today(now);
    const before = total(today.dropped);
    const drop = (reason: string, count = 1) => { if (count) today.dropped[reason] = (today.dropped[reason] ?? 0) + count; };
    drop("invalid", batch.invalid);
    if (batch.source === "api") drop("lost_by_api", batch.lost);
    const { rows: sent, stale } = rowsOf(batch, now);
    drop("stale", stale);

    let rows = sent;
    if (batch.source === "browser" && sent.length) {
      const { taken, retryAfter } = this.take(batch.verified, batch.subject, sent.length, now);
      drop("rate_limited", sent.length - taken);
      if (!taken) {
        this.saveCountsSometimes(now);
        return { accepted: 0, dropped: sent.length, retryAfter };
      }
      // Failures are worth more than good loads when only some of a beacon fits.
      rows = sent.map((row, at) => ({ row, at })).sort((a, b) => ORDER.indexOf(a.row.priority) - ORDER.indexOf(b.row.priority) || a.at - b.at)
        .slice(0, taken).sort((a, b) => a.at - b.at).map(({ row }) => row);
    }

    let accepted: Row[] = [];
    let paged = false;
    try {
      this.db.transaction(() => {
        accepted = this.store(rows, now, drop);
        // All that came, not only what the limits let in: an event may be dropped, but someone still saw that screen.
        paged = this.page(sent, now);
        if (accepted.length) this.saveCounts(now);
      });
    } catch (error) {
      this.counts = null;
      throw error;
    }
    if (paged) await this.wake(now);
    this.saveCountsSometimes(now);
    this.broadcast(accepted, now);
    return { accepted: accepted.length, dropped: total(this.today(now).dropped) - before, retryAfter: null };
  }

  private store(rows: Row[], now: number, drop: (reason: string) => void): Row[] {
    const today = this.today(now);
    const budget = this.limits.rowWritesPerDay - this.limits.reservedWrites;
    if (rows.length) this.prune(now, budget * SHARE.notable);
    const start = today.writes;
    const rollups = new Map<string, Rollup>();
    const accepted: Row[] = [];
    let seq = this.lastSeq();

    for (const row of rows) {
      if (start + (accepted.length + 1) * EVENT_WRITES > budget * SHARE[row.priority]) {
        drop(`budget_${row.priority}`);
        continue;
      }
      const slow = row.duration !== null && row.duration > SLO_MS;
      const fast = row.priority === "success" && !slow;
      // Decided by the trace, so every event of a launch is kept or none is. Slow loads are all kept.
      const thin = fast && today.successes >= this.limits.successesPerDay;
      if (row.priority === "success") today.successes += 1;
      if (thin && parseInt(row.trace?.slice(-4) ?? "0", 16) % SAMPLE_ONE_IN) {
        drop("sampled");
        continue;
      }
      const weight = thin ? SAMPLE_ONE_IN : 1;
      const earlier = row.trace && row.outcome !== "play_incident" ? this.db.query<{ outcome: string; duration: number | null; seq: number }>(
        "SELECT outcome, duration, seq FROM events WHERE key >= ? AND key < ? AND verified = ? AND outcome != 'play_incident'", `${row.trace}:`, `${row.trace};`, Number(row.verified),
      ).toArray() : [];
      seq = Math.max(seq + 1, seqAt(now));
      const written = this.write(`
        INSERT OR IGNORE INTO events (seq, key, at, verified, player, app, surface, name, build, outcome, duration, weight, body)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, seq, row.verified ? row.key : `anonymous:${row.key}`, row.at, Number(row.verified), row.player, row.app, row.surface, row.name, row.build, row.outcome,
      row.duration, weight, JSON.stringify(row.shown));
      if (!written) {
        drop("duplicate");
        continue;
      }
      if (row.incident && row.trace) {
        this.write("INSERT INTO incidents (seq, trace_prefix, body) VALUES (?, ?, ?)", seq, row.trace.slice(0, 7), JSON.stringify(row.shown));
      }
      if (row.outcome !== "play_incident") this.tally(this.rollup(rollups, row, now), row, weight, earlier, now);
      accepted.push(row);
    }
    today.accepted += accepted.length;
    // Nobody signed out can open, reopen or add to an issue, so a stranger can never set an agent to work.
    this.cluster(accepted.filter(({ verified }) => verified), rollups, now, drop);
    return accepted;
  }

  protected async wake(at: number) { await this.ctx.storage.setAlarm(at); }

  protected sendPost(url: string, init: RequestInit) { return fetch(url, init); }

  private async post(url: string, body: object, headers: Record<string, string> = {}) {
    const destination = url === NTFY_URL ? "ntfy" : url === RELAY_URL ? "relay" : "fixer";
    try {
      const response = await this.sendPost(url, {
        method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "cozy-perf-pager/1", ...headers },
        body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(10_000),
      });
      if (url === NTFY_URL && response.ok) {
        const receipt: unknown = await response.json().catch(() => null);
        if (!receipt || typeof receipt !== "object" || !("event" in receipt) || receipt.event !== "message"
          || !("topic" in receipt) || !("topic" in body) || receipt.topic !== body.topic) return "invalid_receipt";
        return null;
      }
      const accepted = url === RELAY_URL ? response.status === 204 : response.ok;
      if (!accepted) console.error(JSON.stringify({ event: "pager_http_failure", destination, status: response.status }));
      await response.body?.cancel().catch(() => {});
      return accepted ? null : `http_${response.status}`;
    } catch (error) {
      const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network";
      console.error(JSON.stringify({ event: "pager_request_failed", destination, reason }));
      return reason;
    }
  }

  private openPage() { return this.db.query<Page>("SELECT * FROM pages WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1").toArray()[0]; }

  /** Written with the events themselves, so a failure that came in is always told, even after a restart. */
  private page(rows: Row[], now: number) {
    const spent = this.today(now).writes > this.limits.rowWritesPerDay - this.limits.reservedWrites;
    const failures = rows.filter(sawFailure);
    if (!failures.length) return false;
    const open = this.openPage();
    // Under a flood one open page says enough, and what is kept back for the counts stays theirs.
    if (spent && open) return false;
    const launches: Launch[] = open ? JSON.parse(open.launches) : [];
    let count = open?.count ?? 0;
    for (const row of failures) {
      const held = launches.find(({ trace }) => trace === row.trace);
      if (held) {
        // The copy a closing page sends has no ticket. The signed one may come after it.
        held.player ??= row.player;
        continue;
      }
      // An older page already told of this launch.
      if (!this.write("INSERT OR IGNORE INTO paged (trace, at) VALUES (?, ?)", row.trace, now)) continue;
      launches.push(launchOf(row, now));
      count += 1;
    }
    const kept = JSON.stringify(launches.slice(-PAGER.mostLaunches));
    if (open) this.write("UPDATE pages SET last_at = ?, count = ?, launches = ? WHERE id = ?", count > open.count ? now : open.last_at, count, kept, open.id);
    else if (count) {
      this.write("DELETE FROM paged WHERE at < ?", now - PAGER.rememberMs);
      this.write("INSERT INTO pages (opened_at, last_at, count, told, failed_sends, fixer_tries, launches) VALUES (?, ?, ?, 0, 0, 0, ?)", now, now, count, kept);
    }
    return count > 0;
  }

  /** Runs only while a page is open, so an idle object still sleeps. */
  async alarm() {
    const page = this.openPage();
    if (!page) return;
    const now = this.now();
    this.today(now);
    if (dueAt(page) <= now) await this.tell(page, now);
    await this.callFixer(page, now);
    const next = this.openPage();
    if (next) await this.wake(Math.max(dueAt(next), this.now() + SECOND));
    this.saveCountsSometimes(now);
  }

  private pagerConfig() {
    return { configured: Boolean(this.env.NTFY_TOPIC?.trim()), relay_configured: Boolean(this.env.PAGER_RELAY_KEY?.trim()) };
  }

  private async deliver(message: ReturnType<typeof failureMessage>, via: PagerVia): Promise<Pick<PagerTestResult, "channel" | "delivery_error" | "direct_error">> {
    const topic = this.env.NTFY_TOPIC?.trim();
    const key = this.env.PAGER_RELAY_KEY?.trim();
    const token = this.env.NTFY_TOKEN?.trim();
    if (!topic) return { channel: via === "relay" ? "relay" : "ntfy", delivery_error: "topic_missing" };
    const page = { topic, ...message };
    let direct: string | null = null;
    if (via === "auto") {
      direct = await this.post(NTFY_URL, page, token ? { Authorization: `Bearer ${token}` } : {});
      if (!direct || !key || !canRelay(direct)) return { channel: "ntfy", delivery_error: direct };
    }
    if (!key) return { channel: "relay", delivery_error: "relay_unconfigured" };
    const envelope = { sent: Math.floor(this.now() / SECOND), page };
    const error = await this.post(RELAY_URL, envelope, { "X-Cozy-Page": await signPage(key, envelope) });
    return {
      channel: "relay", ...(direct && { direct_error: direct }),
      delivery_error: error ? `${direct ? direct + "_" : ""}relay_${error}` : null,
    };
  }

  async testPager(via: PagerVia = "auto"): Promise<PagerTestResult> {
    const result = await this.deliver({
      title: "Perf pager test", message: "This is a test of Arcade alert delivery.", priority: 3, tags: ["test_tube"],
    }, via);
    return { ...this.pagerConfig(), ...result, ok: result.delivery_error === null };
  }

  private async tell(page: Page, now: number) {
    const quiet = page.count === page.told;
    const message = quiet ? quietMessage(page) : failureMessage(page, JSON.parse(page.launches));
    const { channel, delivery_error: failure, direct_error } = await this.deliver(message, "auto");
    if (channel === "relay" && !failure) {
      console.info(JSON.stringify({ event: "pager_relay_delivered", page: page.id, quiet, direct_error }));
    }
    if (failure) {
      console.error(JSON.stringify({
        event: "pager_delivery_failed", page: page.id, attempt: page.failed_sends + 1, quiet, reason: failure,
      }));
      this.write("UPDATE pages SET tried_at = ?, failed_sends = failed_sends + 1, delivery_error = ? WHERE id = ?", now, failure, page.id);
    } else if (quiet) this.write("UPDATE pages SET closed_at = ?, failed_sends = 0, delivery_error = NULL WHERE id = ? AND count = ?", now, page.id, page.count);
    else this.write("UPDATE pages SET told = ?, tried_at = ?, failed_sends = 0, delivery_error = NULL WHERE id = ?", page.count, now, page.id);
  }

  private async callFixer(page: Page, now: number) {
    const { PAGER_FIXER_URL: url } = this.env;
    if (!url || page.fixer_at !== null || page.fixer_tries >= PAGER.fixerTries || !confirmed(JSON.parse(page.launches))) return;
    const [{ n }] = this.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM pages WHERE fixer_at > ?", now - DAY).toArray();
    if (n >= PAGER.fixesPerDay) return;
    // Only a number: what players send must never reach an agent as words.
    const called = (await this.post(url, { event: "arcade_failure_confirmed", page: page.id })) === null;
    if (!called) console.error(JSON.stringify({ event: "pager_fixer_failed", page: page.id, attempt: page.fixer_tries + 1 }));
    this.write("UPDATE pages SET fixer_tries = fixer_tries + 1, fixer_at = ? WHERE id = ?", called ? now : null, page.id);
  }

  async pager() {
    const open = this.openPage();
    // The watchdog asks every few minutes, which also mends an open page that lost its alarm.
    if (open && await this.ctx.storage.getAlarm() === null) await this.wake(Math.max(dueAt(open), this.now()));
    const pages = this.db.query<Page>("SELECT * FROM pages ORDER BY id DESC LIMIT 10").toArray();
    return {
      ...this.pagerConfig(), fixer: Boolean(this.env.PAGER_FIXER_URL),
      pages: pages.map(({ launches, ...page }) => ({
        id: page.id, opened_at: iso(page.opened_at), last_at: iso(page.last_at), closed_at: page.closed_at === null ? null : iso(page.closed_at),
        count: page.count, told: page.told, failed_sends: page.failed_sends, delivery_error: page.delivery_error, fixer_at: page.fixer_at === null ? null : iso(page.fixer_at),
        launches: (JSON.parse(launches) as Launch[]).map(({ player, at, ...launch }) => ({ ...launch, at: iso(at), signed_in: player !== null })),
      })),
    };
  }

  private rollup(rollups: Map<string, Rollup>, row: Row, now: number): Rollup {
    const hour = Math.floor(now / HOUR);
    // Made-up names from people signed out all land in one line per surface.
    const [app, name] = row.verified ? [row.app, row.name] : ["_anonymous", "_anonymous"];
    const at = [hour, app, row.surface, name, Number(row.verified)] as const;
    const key = JSON.stringify(at);
    const held = rollups.get(key);
    if (held) return held;
    const stored = this.db.query<Stored<Rollup>>(
      "SELECT * FROM rollups_hourly WHERE hour = ? AND app = ? AND surface = ? AND name = ? AND verified = ?", ...at,
    ).toArray()[0];
    const found: Rollup = stored ? { ...stored, buckets: JSON.parse(stored.buckets) } : {
      hour, app, surface: row.surface, name, verified: Number(row.verified), launches: 0, samples: 0, buckets: emptyBuckets(),
      cache_hit: 0, cache_partial: 0, cache_miss: 0, cache_evicted: 0, reloads: 0, rage_reloads: 0, stuck: 0, errors: 0,
    };
    rollups.set(key, found);
    return found;
  }

  private tally(rollup: Rollup, row: Row, weight: number, earlier: { outcome: string; duration: number | null; seq: number }[], now: number) {
    if (!earlier.length) rollup.launches += weight;
    const timed = earlier.find(({ duration }) => duration !== null);
    if (row.duration !== null) {
      if (!timed) {
        rollup.samples += weight;
        rollup.buckets[bucketOf(row.duration)] += weight;
      } else if (timed.duration !== null && timed.seq >= seqAt(Math.floor(now / HOUR) * HOUR)) {
        // "ready" comes before the first frame. The first frame is the better time, so it takes the place of the other.
        const from = bucketOf(timed.duration);
        const moved = Math.min(weight, rollup.buckets[from]);
        rollup.buckets[from] -= moved;
        rollup.buckets[bucketOf(row.duration)] += moved;
      }
    }
    if (row.stuck && !earlier.some(({ outcome }) => outcome === "stuck" || outcome === "unsure")) rollup.stuck += weight;
    if (row.failed) rollup.errors += weight;
    if (row.outcome === "reloaded") rollup.reloads += weight;
    const { cache } = row.shown;
    if (cache === "hit" || cache === "partial" || cache === "miss" || cache === "evicted") rollup[`cache_${cache}`] += weight;
  }

  private cluster(rows: Row[], rollups: Map<string, Rollup>, now: number, drop: (reason: string) => void) {
    for (const build of new Set(rows.map((row) => row.build))) {
      if (build) this.write("INSERT OR IGNORE INTO builds (sha, first_seen_at) VALUES (?, ?)", build, now);
    }
    const opened = new Map<string, { issue: Issue; fresh: boolean }>();
    const raise = (row: Row) => this.raise(row, opened, now, drop);

    for (const row of rows) {
      const kind = row.issue?.kind;
      if (kind === "stuck" || kind === "chunk" || kind === "integrity" || kind === "stall" || kind === "killed") raise(row);
    }
    for (const group of this.groups(rows, "reload", (row) => [row.player, row.surface, row.name])) {
      const [{ player, surface, name }] = group;
      const times = this.db.query<{ at: number }>(
        "SELECT at FROM events WHERE seq >= ? AND player = ? AND surface = ? AND name = ? AND outcome = 'reloaded'", seqAt(now - LATE_MS), player, surface, name,
      ).toArray();
      if (!this.together(times, group, RELOADS)) continue;
      this.rollup(rollups, group[0], now).rage_reloads += 1;
      group.forEach(raise);
    }
    for (const group of this.groups(rows, "server", (row) => [row.name])) {
      const times = this.db.query<{ at: number }>(
        "SELECT at FROM events WHERE seq >= ? AND app = 'commons-api' AND name = ? AND outcome IN ('server_error', 'shed_request')", seqAt(now - LATE_MS), group[0].name,
      ).toArray();
      if (this.together(times, group, SERVER_ERRORS)) group.forEach(raise);
    }
    this.saveRollups(rollups);
    for (const group of this.groups(rows, "slow", (row) => [row.app, row.surface, row.name])) {
      if (this.breached(group[0], now)) group.forEach(raise);
    }
    for (const { issue, fresh } of opened.values()) this.saveIssue(issue, fresh);
  }

  private groups(rows: Row[], kind: string, by: (row: Row) => unknown[]): Row[][] {
    return [...Map.groupBy(rows.filter(({ issue }) => issue?.kind === kind), (row) => JSON.stringify(by(row))).values()];
  }

  private together(times: { at: number }[], group: Row[], { count, windowMs }: { count: number; windowMs: number }) {
    const fresh = new Set(group.map(({ at }) => at));
    return burst(times.map(({ at }) => ({ at, fresh: fresh.has(at) })), count, windowMs);
  }

  private breached({ app, surface, name }: Row, now: number) {
    const buckets = emptyBuckets();
    const hours = this.db.query<{ buckets: string }>(
      "SELECT buckets FROM rollups_hourly WHERE hour > ? AND app = ? AND surface = ? AND name = ? AND verified = 1", Math.floor(now / HOUR) - 24, app, surface, name,
    );
    for (const hour of hours) JSON.parse(hour.buckets).forEach((count: number, at: number) => { buckets[at] += count; });
    // Fewer loads than this and one slow phone would open an issue. They are still listed under slow_launches.
    return buckets.reduce((sum, count) => sum + count, 0) >= SAMPLES_FOR_P99 && (bucketPercentile(buckets, 0.99) ?? 0) > SLO_MS;
  }

  private raise(row: Row, opened: Map<string, { issue: Issue; fresh: boolean }>, now: number, drop: (reason: string) => void) {
    const fingerprint = fingerprintOf(row);
    let found = opened.get(fingerprint);
    if (!found) {
      const issue = this.db.query<Issue>("SELECT * FROM issues WHERE fingerprint = ?", fingerprint).toArray()[0];
      if (issue) found = { issue, fresh: false };
      else {
        const today = this.today(now);
        if (today.issuesOpened >= this.limits.issuesPerDay) return drop("issue_limit");
        today.issuesOpened += 1;
        found = { issue: newIssue(0, fingerprint, row, this.lastGood(row, now)), fresh: true };
      }
      opened.set(fingerprint, found);
    }
    const { issue } = found;
    const [last, mine] = [this.buildOrder(issue.last_seen_sha), this.buildOrder(row.build)];
    // A tab left open on the broken build says nothing about the fix. Only a build that came after the last bad one does.
    const newer = row.build ? mine > last : row.at > (issue.resolved_at ?? Infinity) + RESOLVED_GRACE_MS;
    touch(issue, row, { reopen: issue.status === "resolved" && newer, newest: mine >= last });
  }

  private buildOrder(sha: string | null) {
    return sha ? this.db.query<{ n: number }>("SELECT n FROM builds WHERE sha = ?", sha).toArray()[0]?.n ?? 0 : 0;
  }

  private lastGood({ app, surface, name, at }: Row, now: number) {
    const good = this.db.query<{ at: number; build: string | null }>(`
      SELECT at, build FROM (SELECT * FROM events WHERE seq <= ? ORDER BY seq DESC LIMIT ?)
      WHERE verified = 1 AND app = ? AND surface = ? AND name = ? AND duration IS NOT NULL AND duration <= ? AND at < ? ORDER BY seq DESC LIMIT 1
    `, seqAt(now + 1), GOOD_LOADS_READ, app, surface, name, SLO_MS, at).toArray()[0];
    return good ? JSON.stringify({ at: iso(good.at), build: good.build }) : null;
  }

  private saveRollups(rollups: Map<string, Rollup>) {
    for (const rollup of rollups.values()) {
      const names = Object.keys(rollup);
      const values = Object.values(rollup).map((value: SqlStorageValue | number[]) => (Array.isArray(value) ? JSON.stringify(value) : value));
      this.write(`INSERT OR REPLACE INTO rollups_hourly (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, ...values);
    }
  }

  private saveIssue({ n, ...issue }: Issue, fresh: boolean) {
    const names = Object.keys(issue);
    if (fresh) this.write(`INSERT INTO issues (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, ...Object.values(issue));
    else this.write(`UPDATE issues SET ${names.map((name) => `${name} = ?`).join(", ")} WHERE n = ?`, ...Object.values(issue), n);
  }

  private write(sql: string, ...bindings: SqlStorageValue[]) {
    const cursor = this.db.query(sql, ...bindings);
    cursor.toArray();
    if (this.counts) this.counts.writes += cursor.rowsWritten;
    return cursor.rowsWritten;
  }

  private lastSeq() {
    return this.db.query<{ seq: number }>("SELECT seq FROM events ORDER BY seq DESC LIMIT 1").toArray()[0]?.seq ?? 0;
  }

  /** Old rows go when new ones come. A timer would keep this object awake, and that is what costs money. */
  private prune(now: number, most: number) {
    const old = [["events", "seq", seqAt(now - EVENT_DAYS * DAY)], ["incidents", "seq", seqAt(now - INCIDENT_DAYS * DAY)]] as const;
    for (const [table, key, before] of old) {
      if (this.today(now).writes > most) return;
      this.write(`DELETE FROM ${table} WHERE ${key} IN (SELECT ${key} FROM ${table} WHERE ${key} < ? ORDER BY ${key} LIMIT ?)`, before, PRUNE_ROWS);
    }
    const hour = Math.floor(now / HOUR) - ROLLUP_DAYS * 24;
    this.write(`
      DELETE FROM rollups_hourly WHERE (hour, app, surface, name, verified) IN
        (SELECT hour, app, surface, name, verified FROM rollups_hourly WHERE hour < ? ORDER BY hour LIMIT ?)
    `, hour, PRUNE_ROWS);
    this.write("DELETE FROM daily_caps WHERE day < ?", iso(now - ROLLUP_DAYS * DAY).slice(0, 10));
  }

  private take(verified: boolean, subject: string, wanted: number, now: number) {
    const { burst: most, perMinute } = verified ? this.limits.verified : this.limits.anonymous;
    const key = `${verified ? "player" : "address"}:${subject}`;
    const held = this.buckets.get(key) ?? { tokens: most, at: now };
    const tokens = Math.min(most, held.tokens + Math.max(0, now - held.at) * perMinute / MINUTE);
    const taken = Math.min(wanted, Math.floor(tokens));
    this.buckets.delete(key);
    this.buckets.set(key, { tokens: tokens - taken, at: now });
    if (this.buckets.size > MOST_BUCKETS) {
      for (const oldest of this.buckets.keys()) {
        this.buckets.delete(oldest);
        break;
      }
    }
    return { taken, retryAfter: Math.max(1, Math.ceil((1 - (tokens - taken)) * 60 / perMinute)) };
  }

  private today(now: number): Today {
    const day = iso(now).slice(0, 10);
    if (this.counts?.day === day) return this.counts;
    const stored = this.db.query<{ row_writes: number; accepted: number; successes: number; issues_opened: number; dropped: string }>(
      "SELECT * FROM daily_caps WHERE day = ?", day,
    ).toArray()[0];
    const dropped: Counts = stored ? JSON.parse(stored.dropped) : {};
    this.counts = {
      day, dropped, writes: stored?.row_writes ?? 0, accepted: stored?.accepted ?? 0, successes: stored?.successes ?? 0,
      issuesOpened: stored?.issues_opened ?? 0, savedDrops: total(dropped), savedAt: now,
    };
    return this.counts;
  }

  private saveCounts(now: number) {
    const today = this.today(now);
    if (today.writes >= this.limits.rowWritesPerDay) return;
    // Its own write has to be in the number it saves.
    this.db.query(`INSERT OR REPLACE INTO daily_caps (day, row_writes, accepted, successes, issues_opened, dropped) VALUES (?, ?, ?, ?, ?, ?)`,
      today.day, today.writes + 1, today.accepted, today.successes, today.issuesOpened, JSON.stringify(today.dropped)).toArray();
    today.writes += 1;
    today.savedDrops = total(today.dropped);
    today.savedAt = now;
  }

  /** A flood of refused events must not cost a write each: a save waits for a minute or for a twentieth more of them. */
  private saveCountsSometimes(now: number) {
    const today = this.today(now);
    const [all, unsaved] = [total(today.dropped), total(today.dropped) - today.savedDrops];
    if (unsaved && (unsaved * 20 >= all || now - today.savedAt >= SAVE_COUNTS_EVERY_MS)) this.saveCounts(now);
  }

  inbox({ severity, days, limit }: { severity: Severity | null; days: number; limit: number }) {
    const wanted = SEVERITIES.slice(severity ? SEVERITIES.indexOf(severity) : 0);
    const issues = this.db.query<Issue>(`
      SELECT * FROM issues WHERE status NOT IN ('resolved', 'muted') AND last_seen_at >= ? AND severity IN (${wanted.map(() => "?").join(", ")})
      ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, impact_score DESC, n LIMIT ?
    `, this.now() - days * DAY, ...wanted, limit).toArray();
    return { issues: issues.map((issue) => summarize(issue, this.now())) };
  }

  private find(id: string) {
    const n = ISSUE_ID.exec(id)?.[1];
    return n ? this.db.query<Issue>("SELECT * FROM issues WHERE n = ?", Number(n)).toArray()[0] ?? null : null;
  }

  issue(id: string) {
    const issue = this.find(id);
    return issue && { issue: detail(issue, this.now()) };
  }

  setStatus(id: string, status: IssueStatus, sha: string | null): Record<string, unknown> | "busy" | null {
    const now = this.now();
    const issue = this.find(id);
    if (!issue) return null;
    if (this.today(now).writes + 4 > this.limits.rowWritesPerDay) return "busy";
    const resolved = status === "resolved";
    this.db.transaction(() => {
      this.write("UPDATE issues SET status = ?, resolved_at = ?, resolved_sha = ? WHERE n = ?", status, resolved ? now : null, resolved ? sha : null, issue.n);
      this.write("DELETE FROM snapshot_cache");
      this.saveCounts(now);
    });
    this.unsaved = null;
    return this.issue(id);
  }

  code(code: string) {
    const found = decodePhotoCode(code);
    if (!found.ok || !found.tracePrefix) return null;
    const prefix = found.tracePrefix;
    const incidents = this.db.query<{ body: string }>("SELECT body FROM incidents WHERE trace_prefix = ? ORDER BY seq DESC LIMIT 20", prefix).toArray();
    // A load that got stuck and then opened after all has its good end only here. "g" sorts after every hex digit.
    const loads = ["", "anonymous:"].flatMap((sender) => this.db.query<{ body: string }>(
      "SELECT body FROM events WHERE key >= ? AND key < ? LIMIT 20", sender + prefix, `${sender}${prefix}g`).toArray());
    const events = parsed<Shown>([...new Set([...incidents, ...loads].map(({ body }) => body))].map((body) => ({ body })));
    const matching = new Set(events.filter((event) => event.photo_code === found.normalized && event.trace).map((event) => event.trace));
    const related = matching.size ? events.filter(({ trace }) => matching.has(trace)) : events;
    return {
      photo_code: found.normalized, stage: found.stage, error_class: found.errorClass, trace_prefix: prefix,
      // What the page said comes first, because only that names the game.
      events: related.sort((a, b) => Number(a.surface === "api") - Number(b.surface === "api") || b.at.localeCompare(a.at)),
    };
  }

  events(limit: number) {
    return { events: parsed<Shown>(this.db.query<{ body: string }>("SELECT body FROM events ORDER BY seq DESC LIMIT ?", limit).toArray()) };
  }

  /** Whether loads on a build are free of an issue. It gives numbers, and `cozy perf verify` decides. */
  verify(id: string, build: string) {
    const issue = this.find(id);
    if (!issue) return null;
    // People shorten a build to 7 characters. "g" sorts after every hex digit.
    const loads = this.db.query<{ key: string; at: number; player: string | null; outcome: string; duration: number | null }>(`
      SELECT key, at, player, outcome, duration FROM events
      WHERE verified = 1 AND app = ? AND surface = ? AND name = ? AND build >= ? AND build < ? AND outcome != 'play_incident' ORDER BY seq
    `, issue.app, issue.surface, issue.name, build, `${build}g`).toArray();
    // The last word on a launch counts: one that was slow to answer and then painted is not stuck.
    const launches = [...new Map(loads.map((load) => [issue.surface === "api" ? load.key : load.key.split(":")[0], load])).values()];
    const count = (...outcomes: string[]) => launches.filter(({ outcome }) => outcomes.includes(outcome)).length;
    const times = launches.flatMap(({ duration }) => (duration === null ? [] : [duration]));
    const reloads = Map.groupBy(launches.filter(({ outcome }) => outcome === "reloaded"), ({ player }) => player);
    const rage = [...reloads.values()].filter((each) => burst(each.map(({ at }) => ({ at, fresh: true })), RELOADS.count, RELOADS.windowMs)).length;
    const [stuck, errors, p99] = [count("stuck", "unsure"), count("session_error", "session_timeout", "shelf_error", "error", "killed", "server_error", "shed_request"), percentile(times, 0.99)];
    return {
      id, filters: { build },
      stats: {
        launches: launches.length, sample_count: times.length, sample_sufficient: times.length >= SAMPLES_FOR_P99,
        stuck_count: stuck, error_count: errors, rage_reload_count: rage, p50_ms: percentile(times, 0.5), p95_ms: percentile(times, 0.95), p99_ms: p99,
        slo_p99_target_ms: SLO_MS, slo_met: stuck + errors + rage ? false : p99 === null ? null : p99 <= SLO_MS,
      },
    };
  }

  private daySpan(day: string) {
    const start = dayStart(day);
    if (start === null) throw new Error("Not a day");
    return [seqAt(start), seqAt(start + DAY)] as const;
  }

  archiveCount(day: string) {
    return this.db.query<{ rows: number }>("SELECT COUNT(*) AS rows FROM events WHERE seq >= ? AND seq < ?", ...this.daySpan(day)).one().rows;
  }

  archivePage(day: string, after: number): ArchivePage {
    const [from, to] = this.daySpan(day);
    const rows = this.db.query<{ seq: number; player: string | null; weight: number; body: string }>(
      "SELECT seq, player, weight, body FROM events WHERE seq >= ? AND seq < ? ORDER BY seq LIMIT ?", Math.max(from, after + 1), to, ARCHIVE_ROWS,
    ).toArray();
    const lines = rows.map(({ seq, player, weight, body }) => `${JSON.stringify({ received_at: iso(Math.floor(seq / 1000)), player, weight, ...JSON.parse(body) })}\n`);
    return { lines: lines.join(""), rows: rows.length, next: rows.length === ARCHIVE_ROWS ? rows[rows.length - 1].seq : null };
  }

  snapshot(): { etag: string; body: string } {
    const now = this.now();
    const stored = this.unsaved ?? this.db.query<Snapshot & Record<string, SqlStorageValue>>("SELECT * FROM snapshot_cache").toArray()[0];
    const seq = this.lastSeq();
    // The newest hour is part of the summary, so it also goes stale when nothing happens at all.
    const dirty = !stored || stored.through_seq !== seq || Math.floor(stored.built_at / HOUR) !== Math.floor(now / HOUR);
    if (stored && (!dirty || now - stored.built_at < SNAPSHOT_EVERY_MS)) return stored;
    const summary = this.summary(now);
    // The time is left out of the tag: the same facts read a minute later are still the same facts.
    const next: Snapshot = { etag: `"${sha256(JSON.stringify(summary)).slice(0, 32)}"`, built_at: now, through_seq: seq, body: JSON.stringify({ built_at: iso(now), ...summary }) };
    this.unsaved = next;
    if (this.today(now).writes + 3 <= this.limits.rowWritesPerDay) {
      this.db.transaction(() => {
        this.write("INSERT OR REPLACE INTO snapshot_cache (id, etag, built_at, through_seq, body) VALUES (1, ?, ?, ?, ?)", next.etag, now, seq, next.body);
        this.saveCounts(now);
      });
    }
    return next;
  }

  /** The newest events of a day in one read: how long each load took, the slow ones, and what the API reported. */
  private newest(from: number) {
    const rows = this.db.query<{ seq: number; verified: number; app: string; surface: string; name: string; duration: number | null; launch: string; body: string | null }>(`
      SELECT seq, verified, app, surface, name, duration, substr(key, 1, 16) AS launch, CASE WHEN surface = 'api' THEN body END AS body
      FROM events WHERE seq >= ? ORDER BY seq DESC LIMIT ?
    `, from, SUMMARY_EVENTS).toArray();
    const known = rows.filter(({ verified }) => verified);
    // "ready" and the first frame are one load, and the newer of them has the better time.
    const launches = new Map<string, { app: string; surface: string; name: string; ms: number }>();
    for (const { launch, app, surface, name, duration } of known) {
      if (duration !== null && !launches.has(launch)) launches.set(launch, { app, surface, name, ms: duration });
    }
    const slow = known.filter(({ duration }) => duration !== null && duration > SLO_MS).slice(0, 20)
      .flatMap(({ seq }) => this.db.query<{ body: string }>("SELECT body FROM events WHERE seq = ?", seq).toArray());
    return {
      times: [...launches.values()].reverse(), slow: parsed<Shown>(slow), partial: rows.length === SUMMARY_EVENTS,
      server: parsed<Shown>(known.flatMap(({ body }) => (body === null ? [] : [{ body }]))),
    };
  }

  private summary(now: number) {
    const today = this.today(now);
    const hour = Math.floor(now / HOUR);
    const rollups = this.db.query<Stored<Rollup> & Record<string, SqlStorageValue>>("SELECT * FROM rollups_hourly WHERE hour > ?", hour - 48).toArray()
      .map((rollup) => ({ ...rollup, buckets: JSON.parse(rollup.buckets) as number[] }));
    const add = (group: Rollup[]) => {
      const sum = (name: "launches" | "samples" | "stuck" | "errors" | "reloads" | "rage_reloads" | "cache_hit" | "cache_partial" | "cache_miss" | "cache_evicted") =>
        group.reduce((all, each) => all + each[name], 0);
      const buckets = emptyBuckets().map((_, at) => group.reduce((all, each) => all + each.buckets[at], 0));
      const samples = sum("samples");
      return {
        launches: sum("launches"), samples, low_sample: samples < SAMPLES_FOR_P99,
        p50_ms: bucketPercentile(buckets, 0.5), p95_ms: bucketPercentile(buckets, 0.95), p99_ms: bucketPercentile(buckets, 0.99),
        stuck: sum("stuck"), errors: sum("errors"), reloads: sum("reloads"), rage_reloads: sum("rage_reloads"),
        cache: { hit: sum("cache_hit"), partial: sum("cache_partial"), miss: sum("cache_miss"), evicted: sum("cache_evicted") },
      };
    };
    const known = rollups.filter(({ verified }) => verified);
    const lastDay = rollups.filter((rollup) => rollup.hour > hour - 24);
    const pages = lastDay.filter(({ verified, surface }) => verified && surface !== "api");
    const { times, slow, server, partial } = this.newest(seqAt((hour - 23) * HOUR));
    const group = (by: (each: Group) => Group) => {
      const keyOf = (each: Group) => JSON.stringify(by(each));
      const raw = Map.groupBy(times, keyOf);
      return [...Map.groupBy(pages, keyOf)].map(([key, rows]) => {
        const numbers = add(rows);
        // Too few for a percentile, so each load is shown as it was.
        return { ...by(rows[0]), ...numbers, ...(numbers.low_sample && { raw_ms: (raw.get(key) ?? []).slice(-SAMPLES_FOR_P99).map(({ ms }) => ms) }) };
      }).sort((x, y) => y.stuck + y.errors - (x.stuck + x.errors) || y.launches - x.launches);
    };
    const summary = {
      slo_ms: SLO_MS,
      today: {
        day: today.day, row_writes: today.writes, row_write_limit: this.limits.rowWritesPerDay, accepted: today.accepted,
        successes: today.successes, sampling: today.successes >= this.limits.successesPerDay, dropped: { ...today.dropped },
      },
      statuses: Object.fromEntries(this.db.query<{ status: string; count: number }>("SELECT status, COUNT(*) AS count FROM issues GROUP BY status ORDER BY status").toArray()
        .map(({ status, count }) => [status, count])),
      issues: this.inbox({ severity: null, days: 30, limit: 25 }).issues,
      closed: this.db.query<Issue>(
        "SELECT * FROM issues WHERE status IN ('resolved', 'muted') ORDER BY COALESCE(resolved_at, last_seen_at) DESC LIMIT ?", CLOSED_ISSUES,
      ).toArray().map((issue) => summarize(issue, now)),
      apps: group(({ app }) => ({ app, surface: null, name: null })),
      surfaces: group(({ app, surface }) => ({ app, surface, name: null })),
      last_day: group(({ app, surface, name }) => ({ app, surface, name })).slice(0, 40),
      api: apiSummary(server),
      fridge: thawSummary(server),
      // Whether the day had more events than one summary reads. The API and Fridge numbers are then of the newest ones.
      partial,
      builds: this.db.query<{ sha: string; first_seen_at: number }>("SELECT sha, first_seen_at FROM builds ORDER BY n DESC LIMIT ?", SUMMARY_BUILDS).toArray()
        .map(({ sha, first_seen_at: at }) => ({ sha, first_seen_at: iso(at) })),
      hours: [...Map.groupBy(known, (rollup) => rollup.hour)].sort(([a], [b]) => a - b).map(([at, group]) => ({ at: iso(at * HOUR), ...add(group) })),
      anonymous_last_day: add(lastDay.filter(({ verified }) => !verified)),
      slow_launches: slow,
      incidents: parsed<Shown>(this.db.query<{ body: string }>("SELECT body FROM incidents ORDER BY seq DESC LIMIT 10").toArray())
        // Ten of these could fill the summary by themselves. An issue or a code has them.
        .map(({ forensics: _forensics, ...event }) => event),
    };
    for (const list of [summary.slow_launches, summary.last_day, summary.issues, summary.incidents, summary.hours, summary.closed]) {
      while (JSON.stringify(summary).length > SNAPSHOT_BYTES && list.length > 5) list.length = Math.ceil(list.length / 2);
    }
    return summary;
  }

  fetch(request: Request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    if (this.ctx.getWebSockets().length >= MOST_TAILS) return new Response("Too many viewers", { status: 503, headers: { "Retry-After": "30" } });
    const [client, server] = Object.values(new WebSocketPair());
    // Hibernation: an open page costs nothing while no events come.
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(this.now());
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage() { /* The tail only goes one way. */ }

  webSocketClose(socket: WebSocket) { socket.close(); }

  private broadcast(rows: Row[], now: number) {
    const sockets = rows.length ? this.ctx.getWebSockets() : [];
    if (!sockets.length) return;
    const message = JSON.stringify({ type: "events", events: rows.slice(-50).map(({ shown }) => shown) });
    for (const socket of sockets) {
      try {
        // Who may look is only checked when a socket opens, so none stays open for long.
        if (now - Number(socket.deserializeAttachment()) > TAIL_LIFE_MS) socket.close(4000, "Connect again");
        else socket.send(message);
      } catch {
        // It is already closing.
      }
    }
  }
}
