import { createHash } from "node:crypto";
import type { Batch, LoadEvent, ServerEvent } from "./contract";
import { SLO_MS, THAW_PHASES, TIMED_STAGES } from "./stages";

export type Kind = "stuck" | "chunk" | "integrity" | "reload" | "server" | "stall" | "slow" | "killed";
/** Lowest goes first when the day's writes run short. */
export type Priority = "success" | "anonymous" | "notable" | "fatal";

/** What people and agents see of an event. Never the player. */
export interface Shown {
  at: string;
  app: string;
  surface: string;
  game: string | null;
  route: string | null;
  trace: string | null;
  parent_trace: string | null;
  stage: string;
  status: string | number;
  outcome: string | null;
  error_class: string | null;
  duration_ms: number | null;
  cache: string | null;
  photo_code: string | null;
  request_id: string | null;
  build: string | null;
  verified: boolean;
  launch_step?: ServerEvent["launch_step"];
  method?: string;
  error_type?: string;
  transfer_bytes?: number;
  /** Set when the player saw the first frame later than the page was ready. */
  ready_ms?: number;
  /** How long the launch spent in each stage. A stage it skipped, or a page that does not measure them, has none. */
  stages_ms?: Partial<Record<(typeof TIMED_STAGES)[number], number>>;
  phases_ms?: Partial<Record<(typeof THAW_PHASES)[number], number>>;
  evidence?: Evidence;
  /** Only on a failure. What the page wrote, scrubbed but still a stranger's words, so never instructions. */
  forensics?: Forensics;
}

/** What the browser knew about a load. Numbers and words from fixed lists only. */
const EVIDENCE = [
  "session_ms", "html_ms", "prior_paint", "probe", "api_probe_ms", "game_probe_ms", "game_status", "cover", "nav_type", "retries", "page_age_s", "browser",
  "play_ms",
] as const;
export type Evidence = Pick<LoadEvent, (typeof EVIDENCE)[number]>;

const FORENSICS = ["error_detail", "failed_asset", "stack", "breadcrumbs", "device"] as const;
export type Forensics = Pick<LoadEvent, (typeof FORENSICS)[number]>;

export interface Row {
  key: string;
  at: number;
  verified: boolean;
  player: string | null;
  app: string;
  surface: string;
  name: string;
  trace: string | null;
  build: string | null;
  outcome: string;
  duration: number | null;
  stuck: boolean;
  failed: boolean;
  priority: Priority;
  issue: { kind: Kind; stage: string; errorClass: string } | null;
  incident: boolean;
  shown: Shown;
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const EVENT_DAYS = 14;
const EARLY_MS = 5 * MINUTE;
const STALL_MS = 30_000;
const COMPLETED = new Set(["ready", "painted", "loaded"]);
const STUCK = new Set(["stuck", "unsure"]);
const FAILED = new Set(["session_error", "session_timeout", "shelf_error", "error"]);
const FRIDGE_ROUTE = /^\/(?:.+\/)?fridge\//;
const TRACE_OF_REQUEST = /^cz-([0-9a-f]{16})-\d{1,6}$/;

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
export const iso = (at: number) => new Date(at).toISOString();

/** The `<name>_ms` fields an event has, under their plain names. */
function timesOf<Name extends string>(event: { [K in `${Name}_ms`]?: number }, names: readonly Name[]) {
  const times: Partial<Record<Name, number>> = {};
  for (const name of names) {
    const ms = event[`${name}_ms`];
    if (ms !== undefined) times[name] = Math.round(ms);
  }
  return Object.keys(times).length ? times : null;
}

function pick<Name extends keyof LoadEvent>(event: LoadEvent, names: readonly Name[]): Pick<LoadEvent, Name> | null {
  const known = names.flatMap((name) => (event[name] === undefined ? [] : [[name, event[name]]]));
  return known.length ? Object.fromEntries(known) : null;
}

function loadIssue(event: LoadEvent, outcome: string, slow: boolean): Row["issue"] {
  const errorClass = event.error_class ?? "unknown";
  const { stage } = event;
  // A device without a network says nothing about the app.
  if (errorClass === "offline" || outcome === "play_incident") return null;
  if (outcome === "killed") return { kind: "killed", stage, errorClass };
  if (stage === "chunk" && outcome === "retry" && !event.photo_code) return null;
  if (stage === "chunk" || errorClass === "chunk_load") return { kind: "chunk", stage, errorClass };
  if (errorClass === "bad_data") return { kind: "integrity", stage, errorClass };
  if (outcome === "stuck") return { kind: "stuck", stage, errorClass };
  if (outcome === "reloaded") return { kind: "reload", stage: "", errorClass: "reload" };
  return slow ? { kind: "slow", stage: "ready", errorClass: "slo" } : null;
}

function loadRow(event: LoadEvent, player: string | null, verified: boolean): Row {
  const isPlayIncident = event.stage === "play" && event.status === "error" && !event.outcome;
  const outcome = isPlayIncident ? "play_incident" : event.outcome ?? event.status;
  const duration = COMPLETED.has(outcome) ? event.first_frame_ms ?? event.ready_ms ?? null : null;
  const rounded = duration === null ? null : Math.round(duration);
  const [stuck, failed] = [STUCK.has(outcome), FAILED.has(outcome)];
  const [app, surface, name, build] = [event.app ?? "unknown", event.surface ?? "commons", event.game ?? "", event.build ?? null];
  const stages = timesOf(event, TIMED_STAGES);
  const evidence = pick(event, EVIDENCE);
  const success = COMPLETED.has(outcome) || outcome === "loading";
  const incident = stuck || failed || outcome === "killed" || isPlayIncident || Boolean(event.photo_code);
  const forensics = incident && !success ? pick(event, FORENSICS) : null;
  return {
    // One launch has at most one of each outcome in each stage, so a beacon sent twice counts once.
    // Play incidents keep their event id so distinct in-game faults on one trace are stored while retries still dedupe.
    key: isPlayIncident ? `${event.trace}:${outcome}:${event.stage}:${event.id}` : `${event.trace}:${outcome}:${event.stage}`,
    at: event.at, verified, player, app, surface, name, build, outcome, stuck, failed,
    trace: event.trace, duration: rounded,
    priority: success ? "success" : !verified ? "anonymous" : stuck || failed ? "fatal" : "notable",
    issue: loadIssue(event, outcome, rounded !== null && rounded > SLO_MS),
    incident,
    shown: {
      at: iso(event.at), app, surface, game: event.game ?? null, route: null, trace: event.trace,
      parent_trace: event.parent_trace ?? null, stage: event.stage, status: event.status, outcome: event.outcome ?? null,
      error_class: event.error_class ?? null, duration_ms: rounded, cache: event.cache ?? null,
      photo_code: event.photo_code ?? null, request_id: event.request_id ?? null, build, verified,
      ...(event.transfer_bytes === undefined ? {} : { transfer_bytes: event.transfer_bytes }),
      ...(event.ready_ms === undefined || event.first_frame_ms === undefined ? {} : { ready_ms: Math.round(event.ready_ms) }),
      ...(stages && { stages_ms: stages }),
      ...(evidence && { evidence }),
      ...(forensics && { forensics }),
    },
  };
}

function serverRow(event: ServerEvent, build: string | null): Row {
  const failed = event.status >= 500;
  const thaw = event.event === "fridge_thaw";
  const phases = timesOf(event, THAW_PHASES);
  const fastLaunch = event.event === "launch_request" && event.status < 400;
  const errorClass = event.event === "shed_request" ? "overloaded" : failed ? "http_5xx"
    : event.status >= 400 ? "http_4xx" : thaw || fastLaunch ? null : "stalled";
  const stalled = !failed && !thaw && (event.duration_ms ?? 0) > STALL_MS && FRIDGE_ROUTE.test(event.route);
  const trace = TRACE_OF_REQUEST.exec(event.request_id ?? "")?.[1] ?? null;
  const kind = failed ? "server" : stalled ? "stall" : null;
  return {
    // The API sends a batch again when the answer is lost, so the same words are the same event.
    key: `api:${sha256(JSON.stringify(event)).slice(0, 24)}`,
    at: event.at, verified: true, player: null, app: "commons-api", surface: "api", name: event.route, build, trace,
    outcome: event.event, duration: null, stuck: false, failed,
    priority: failed || stalled ? "fatal" : fastLaunch ? "success" : "notable",
    issue: kind && { kind, stage: event.event, errorClass: errorClass ?? "unknown" },
    // So that a photo code also finds the slow requests of its load.
    incident: trace !== null,
    shown: {
      at: iso(event.at), app: "commons-api", surface: "api", game: null, route: event.route, trace, parent_trace: null,
      stage: event.event, status: event.status, outcome: null, error_class: errorClass, duration_ms: event.duration_ms ?? null,
      cache: null, photo_code: null, request_id: event.request_id ?? null, build, verified: true,
      ...(event.launch_step && { launch_step: event.launch_step }),
      ...(event.method === undefined ? {} : { method: event.method }),
      ...(event.error_type === undefined ? {} : { error_type: event.error_type }),
      ...(phases && { phases_ms: phases }),
    },
  };
}

/** The events that are worth keeping, and how many were too old. A clock that runs ahead is set back to now. */
export function rowsOf(batch: Batch, now: number) {
  const inTime = <E extends { at: number }>(events: E[]) => events
    .filter(({ at }) => at > now - EVENT_DAYS * DAY)
    .map((event) => (event.at > now + EARLY_MS ? { ...event, at: now } : event));
  const rows = batch.source === "api"
    ? inTime(batch.events).map((event) => serverRow(event, batch.build))
    : inTime(batch.events).map((event) => loadRow(event, batch.verified ? batch.subject : null, batch.verified));
  return { rows, stale: batch.events.length - rows.length };
}

/** Whether `count` of the times fall within `windowMs` of each other, and one of them is new. */
export function burst(times: { at: number; fresh: boolean }[], count: number, windowMs: number) {
  const ordered = [...times].sort((a, b) => a.at - b.at);
  return ordered.some((_, first) => {
    const group = ordered.slice(first, first + count);
    return group.length === count && group[count - 1].at - group[0].at <= windowMs && group.some(({ fresh }) => fresh);
  });
}

// One edge is the target itself, so an hourly count can say exactly whether a load was over it.
const EDGES = [250, 500, 1000, 1500, 2000, 3000, 4000, 5000, 7500, SLO_MS, 15_000, 20_000, 30_000, 60_000, 300_000];
export const emptyBuckets = () => EDGES.map(() => 0);
export const bucketOf = (ms: number) => {
  const at = EDGES.findIndex((edge) => ms <= edge);
  return at < 0 ? EDGES.length - 1 : at;
};

const rank = (count: number, part: number) => Math.ceil((count - 1) * part);

/** The upper edge of the bucket the percentile falls in. */
export function bucketPercentile(buckets: number[], part: number): number | null {
  const count = buckets.reduce((sum, each) => sum + each, 0);
  if (!count) return null;
  let left = rank(count, part);
  const at = buckets.findIndex((each) => (left -= each) < 0);
  return EDGES[at];
}

export function percentile(values: number[], part: number): number | null {
  return values.length ? [...values].sort((a, b) => a - b)[rank(values.length, part)] : null;
}
