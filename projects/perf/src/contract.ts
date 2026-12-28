// What the public ingest Worker and this app agree on. It needs no install, because both Workers bundle it.
import schema from "../../../packages/cozy-perf/schema.json";

export const ISSUE_STATUSES = [
  "new", "triaged", "reproduced", "fix_pr", "deployed", "verifying", "resolved", "muted", "needs_human",
] as const;
export const SEVERITIES = ["low", "medium", "high", "critical"] as const;
export const BUILD = /^[0-9a-f]{7,40}$/;
export const ISSUE_ID = /^PERF-([1-9]\d{0,8})$/;

export type IssueStatus = (typeof ISSUE_STATUSES)[number];
export type Severity = (typeof SEVERITIES)[number];

export interface LoadEvent {
  v: 1;
  id: string;
  at: number;
  trace: string;
  stage: string;
  status: string;
  app?: string;
  build?: string;
  parent_trace?: string | null;
  error_class?: string | null;
  photo_code?: string | null;
  surface?: string;
  game?: string;
  outcome?: string;
  cache?: string;
  request_id?: string;
  ready_ms?: number;
  first_frame_ms?: number;
  connect_ms?: number;
  auth_ms?: number;
  manifest_ms?: number;
  download_ms?: number;
  warm_ms?: number;
  transfer_bytes?: number;
  request_count?: number;
  cached_count?: number;
  session_ms?: number;
  html_ms?: number;
  /** Whether the API and the game's page answered plain requests while the screen was still waiting. */
  prior_paint?: boolean;
  probe?: string;
  api_probe_ms?: number;
  game_probe_ms?: number;
  game_status?: number;
  cover?: string;
  nav_type?: string;
  retries?: number;
  page_age_s?: number;
  browser?: string;
}

export interface ServerEvent {
  v: 1;
  at: number;
  launch_step?: "session" | "frame" | "probe";
  event: "launch_request" | "slow_request" | "server_error" | "shed_request" | "fridge_thaw";
  route: string;
  status: number;
  request_id?: string;
  method?: string;
  duration_ms?: number;
  queue_ms?: number;
  first_byte_ms?: number;
  transfer_ms?: number;
  project?: string | null;
  error_type?: string;
  reason?: string;
}

export type Batch =
  // `subject` is a player's pseudonym or, for someone signed out, a hash of their address. The hash is never stored.
  | { source: "browser"; verified: boolean; subject: string; invalid: number; events: LoadEvent[] }
  | { source: "api"; build: string | null; lost: number; invalid: number; events: ServerEvent[] };

export interface IngestResult {
  accepted: number;
  dropped: number;
  /** Set when a sender is over its own limit and nothing was taken, so it should keep the events and try later. */
  retryAfter: number | null;
}

export interface ArchivePage {
  lines: string;
  rows: number;
  next: number | null;
}

/** The only way in for `cc-perf-ingest`: a named entrypoint, which the app edge has no binding to. */
export interface PerfService {
  ingest(batch: Batch): Promise<IngestResult>;
  inbox(filter: { severity: Severity | null; days: number; limit: number }): Promise<object>;
  issue(id: string): Promise<object | null>;
  verify(id: string, build: string): Promise<object | null>;
  code(code: string): Promise<object | null>;
  events(limit: number): Promise<object>;
  pager(): Promise<object>;
  archiveCount(day: string): Promise<number>;
  archivePage(day: string, after: number): Promise<ArchivePage>;
}

interface Rule {
  type?: string | string[];
  const?: unknown;
  pattern?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  "x-enum"?: string;
}
type Shape = { required: string[]; properties: Record<string, Rule> };
type Check = (value: unknown) => boolean;

const MAX_TEXT = 200;
const isType: Record<string, Check> = {
  boolean: (value) => typeof value === "boolean",
  string: (value) => typeof value === "string",
  number: Number.isFinite,
  integer: Number.isSafeInteger,
  null: (value) => value === null,
};

function checkFor(rule: Rule): Check {
  const types = rule.type === undefined ? [] : [rule.type].flat();
  const pattern = rule.pattern === undefined ? null : new RegExp(rule.pattern);
  const allowed: unknown = rule.enum ?? (rule["x-enum"] && Reflect.get(schema, rule["x-enum"]));
  return (value) => {
    if (value === null) return types.includes("null");
    if (types.length && !types.some((type) => isType[type](value))) return false;
    if ("const" in rule && value !== rule.const) return false;
    if (pattern && !(typeof value === "string" && pattern.test(value))) return false;
    if (Array.isArray(allowed) && !allowed.includes(value)) return false;
    return !(typeof value === "number" && (value < (rule.minimum ?? -Infinity) || value > (rule.maximum ?? Infinity)));
  };
}

function reader<Event>({ required, properties }: Shape) {
  const checks = new Map(Object.entries(properties).map(([name, rule]) => [name, checkFor(rule)]));
  const free = new Set(Object.keys(properties).filter((name) => {
    const { type, pattern, enum: list } = properties[name];
    return [type].flat().includes("string") && !pattern && !list;
  }));
  return (input: unknown): Event | null => {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
    const event: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(input)) {
      const check = checks.get(name);
      if (!check?.(value)) return null;
      event[name] = free.has(name) && typeof value === "string" ? value.replace(/[^\x20-\x7e]/g, " ").slice(0, MAX_TEXT) : value;
    }
    return required.every((name) => event[name] !== undefined && event[name] !== null) ? event as Event : null;
  };
}

export const readLoadEvent = reader<LoadEvent>(schema.LoadEvent);
export const readServerEvent = reader<ServerEvent>(schema.ServerEvent);

/** Start of a UTC day in milliseconds, or null for text that is not a real date. */
export function dayStart(day: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const at = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().startsWith(day) ? at : null;
}

/** The whole body, or null as soon as it is over the limit. The sender's own word for its length is not trusted. */
export async function readBody(request: Request, most: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("Content-Length") ?? 0) > most) return null;
  const parts: Uint8Array[] = [];
  const reader = request.body?.getReader();
  let size = 0;
  for (let read = await reader?.read(); read && !read.done; read = await reader?.read()) {
    size += read.value.byteLength;
    if (size > most) {
      await reader?.cancel();
      return null;
    }
    parts.push(read.value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    body.set(part, at);
    at += part.byteLength;
  }
  return body;
}

export function parseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
  } catch {
    return undefined;
  }
}
