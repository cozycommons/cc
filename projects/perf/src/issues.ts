import type { IssueStatus, Severity } from "./contract";
import type { Kind, Row, Shown } from "./rows";
import { HOUR, iso, sha256 } from "./rows";

// A type, not an interface: only a type matches the row shape that `db.query` asks for.
export type Issue = {
  n: number;
  fingerprint: string;
  kind: Kind;
  app: string;
  surface: string;
  stage: string;
  error_class: string;
  name: string;
  status: IssueStatus;
  severity: Severity;
  first_seen_at: number;
  last_seen_at: number;
  first_seen_sha: string | null;
  last_seen_sha: string | null;
  last_good: string | null;
  resolved_at: number | null;
  resolved_sha: string | null;
  reopened_count: number;
  affected_pseudonyms: string;
  event_count: number;
  impact_score: number;
  sample_traces: string;
  /** `[hour, events][]` of the last day, oldest first. */
  recent: string;
};

const WEIGHT: Record<Kind, number> = { stuck: 10, chunk: 10, integrity: 10, server: 8, stall: 5, reload: 5, killed: 5, slow: 3 };
const MOST_PLAYERS = 50;
const MOST_SAMPLES = 10;
const RECENT_HOURS = 24;
const MOST_IMPACT = 1_000_000_000;

const list = <T>(text: string): T[] => JSON.parse(text);

export const fingerprintOf = ({ app, surface, name, issue }: Row) =>
  sha256([app, surface, issue?.stage, issue?.errorClass, name].join("|"));

function severityOf(kind: Kind, players: number, events: number, reopened: number): Severity {
  if (WEIGHT[kind] < 8) return "medium";
  return players >= 3 || reopened >= 2 || (kind === "server" && events >= 25) ? "critical" : "high";
}

function countHour(issue: Issue, at: number) {
  const hour = Math.floor(at / HOUR);
  const counts = new Map(list<[number, number]>(issue.recent));
  counts.set(hour, (counts.get(hour) ?? 0) + 1);
  const newest = Math.max(...counts.keys());
  issue.recent = JSON.stringify([...counts].filter(([each]) => each > newest - RECENT_HOURS).sort(([a], [b]) => a - b));
}

/** Adds one event to an issue. `reopen` doubles the score it had, before the event counts for anything. */
export function touch(issue: Issue, row: Row, { reopen, newest }: { reopen: boolean; newest: boolean }) {
  const players = list<string>(issue.affected_pseudonyms);
  const another = row.player !== null && !players.includes(row.player) && players.length < MOST_PLAYERS;
  if (another && row.player) players.push(row.player);
  if (reopen) {
    issue.status = "new";
    issue.reopened_count += 1;
    issue.resolved_at = null;
    issue.resolved_sha = null;
    issue.impact_score = Math.min(MOST_IMPACT, issue.impact_score * 2);
  } else {
    issue.impact_score = Math.min(MOST_IMPACT, issue.impact_score + 1 + (another ? WEIGHT[issue.kind] : 0));
  }
  issue.affected_pseudonyms = JSON.stringify(players);
  issue.event_count += 1;
  countHour(issue, row.at);
  issue.last_seen_at = Math.max(issue.last_seen_at, row.at);
  if (newest && row.build) issue.last_seen_sha = row.build;
  issue.sample_traces = JSON.stringify([row.shown, ...list<Shown>(issue.sample_traces)].slice(0, MOST_SAMPLES));
  issue.severity = severityOf(issue.kind, players.length, issue.event_count, issue.reopened_count);
}

export function newIssue(n: number, fingerprint: string, row: Row, lastGood: string | null): Issue {
  const { kind, stage, errorClass } = row.issue ?? { kind: "stuck", stage: "", errorClass: "" };
  return {
    n, fingerprint, kind, app: row.app, surface: row.surface, stage, error_class: errorClass, name: row.name, status: "new",
    severity: "medium", first_seen_at: row.at, last_seen_at: row.at, first_seen_sha: row.build, last_seen_sha: null,
    last_good: lastGood, resolved_at: null, resolved_sha: null, reopened_count: 0, affected_pseudonyms: "[]", event_count: 0, recent: "[]",
    impact_score: row.player === null ? WEIGHT[kind] : 0, sample_traces: "[]",
  };
}

function titleOf({ kind, name, stage, error_class: errorClass }: Issue) {
  const what = name === "_shelf" ? "The game list" : name || "A page";
  return {
    stuck: `${what} got stuck in ${stage}`,
    chunk: `${what} could not load a part of itself (${errorClass})`,
    integrity: `${what} got bad data in ${stage}`,
    reload: `${what} was reloaded again and again`,
    killed: `${what} was closed by the device during play`,
    server: `${what} failed (${errorClass})`,
    stall: `${what} took more than 30 s`,
    slow: `${what} is slow to start`,
  }[kind];
}

export function summarize(issue: Issue, now: number) {
  const counts = new Map(list<[number, number]>(issue.recent));
  const hour = Math.floor(now / HOUR);
  const api = issue.surface === "api";
  return {
    id: `PERF-${issue.n}`, kind: issue.kind, severity: issue.severity, status: issue.status, title: titleOf(issue),
    app: issue.app, surface: issue.surface, game: api ? null : issue.name || null, route: api ? issue.name : null,
    stage: issue.stage || null, error_class: issue.error_class, first_seen_at: iso(issue.first_seen_at),
    last_seen_at: iso(issue.last_seen_at), first_seen_sha: issue.first_seen_sha, last_seen_sha: issue.last_seen_sha,
    reopened_count: issue.reopened_count, event_count: issue.event_count, impact_score: issue.impact_score,
    // A count and never the names, which would let a reader follow one player from issue to issue.
    affected: list(issue.affected_pseudonyms).length,
    // The last 24 hours, oldest first.
    recent: Array.from({ length: RECENT_HOURS }, (_, at) => counts.get(hour - RECENT_HOURS + 1 + at) ?? 0),
  };
}

const known = (values: (string | null)[]) => [...new Set(values.filter((value) => value !== null))];

export function detail(issue: Issue, now: number) {
  const reports = list<Shown>(issue.sample_traces);
  const good: { at: string; build: string | null } | null = issue.last_good && JSON.parse(issue.last_good);
  const bad = { at: iso(issue.first_seen_at), build: issue.first_seen_sha };
  return {
    ...summarize(issue, now),
    resolved_at: issue.resolved_at === null ? null : iso(issue.resolved_at),
    resolved_sha: issue.resolved_sha,
    regression: good && {
      last_good: good, first_bad: bad, changed: good.build && bad.build && good.build !== bad.build ? ["build"] : [],
    },
    request_ids: known(reports.map(({ request_id: id }) => id)),
    photo_codes: known(reports.map(({ photo_code: code }) => code)),
    reports,
  };
}
