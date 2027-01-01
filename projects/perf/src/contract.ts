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
  /** How long a game had been open when the device closed the page. */
  play_ms?: number;
  /** What the page knew about a failure. Free text, so `readLoadEvent` scrubs and cuts it. */
  error_detail?: string;
  stack?: string;
  failed_asset?: string;
  breadcrumbs?: string[];
  device?: string;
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

export type PagerVia = "auto" | "relay";
export interface PagerTestResult {
  ok: boolean;
  configured: boolean;
  relay_configured: boolean;
  channel: "ntfy" | "relay";
  direct_error?: string;
  delivery_error: string | null;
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
  testPager(via: PagerVia): Promise<PagerTestResult>;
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
  maxLength?: number;
  maxItems?: number;
  items?: Rule;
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
  array: Array.isArray,
};

const LONGEST_READ = 4000;
// `cozy-load.js` and `web/src/perf/forensics.js` do the same before anything is sent, and all three are held to
// packages/cozy-perf/tests/scrub-vectors.json. This one decides, because a page can send whatever it likes.
const SECRETS: [RegExp, string][] = [
  [/\b(blob|data):[^\s"'`)]+/gi, "$1:"],
  [/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/"'`)?#]*/gi, ""],
  [/\?(?=[^\s"'`)>.])[^\s"'`)]*?(?=(?::\d+){1,2}(?:[\s"'`)]|$)|[\s"'`)]|$)/g, ""],
  [/([\w/.-])#(?=[^\s"'`)])[^\s"'`)]*?(?=(?::\d+){1,2}(?:[\s"'`)]|$)|[\s"'`)]|$)/g, "$1"],
  [/(^|[^a-z0-9_-])(\/?(?:arcade\/[ws]|fridge\/c))\/[^/\s"'`):?#]+/gi, "$1$2/<ticket>"],
  [/\bBearer\s+[^\s"'`,;)]+/gi, "Bearer <secret>"],
  [/\beyJ[\w-]+(?:\.[\w-]+)*/g, "<secret>"],
  [/(^|[^a-z0-9]|%2F)(?:(?:wl|wp|pt1)\.[\w.-]{6,}|cc[a-z]_[\w-]{6,})/gi, "$1<secret>"],
  [/\b([\w-]{0,20}(?:token|ticket|secret|password|session|signature|profile|auth|code|key))=[^\s"'`&,;)]+/gi, "$1=<secret>"],
  [/\b([\w-]{0,20}(?:token|ticket|secret|password|authorization|cookie|api_?key)["']?\s*:\s*["']?)(?!Bearer)[^\s"'`,;)}]+/gi, "$1<secret>"],
  [/[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63})+/g, "<email>"],
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>"],
  [/\b(?:(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}(?::[0-9a-f]{1,4}){1,7})\b/gi, "<ip>"],
  [/([\\/](?:Users|home)[\\/])[^\\/\s]+/g, "$1<user>"],
];

// `KidsArcade-B3xk9a2f.js` and `meadow_sprite_sheet_2` say what failed. A token of the same length does not look like either.
const FILE_NAME = /^(?:[a-z]+\d{0,3}|\d{1,4})(?:[_-](?:[a-z]+\d{0,3}|\d{1,4}))+$/i;
const BUILT_FILE = /^[a-z_]+-[\w-]{8}$/i;

/** Text without addresses, tickets, tokens, emails or ids. It is cut last, so half a secret is never left at the end. */
export function scrub(text: string, most: number): string {
  let clean = text.length > LONGEST_READ ? text.slice(0, LONGEST_READ).replace(/\S+$/, "") : text;
  clean = clean.replace(/[^\x20-\x7e\n]/g, " ");
  for (const [secret, instead] of SECRETS) clean = clean.replace(secret, instead);
  return clean.replace(/[\w-]{20,}/g, (run, at: number, all: string) => {
    const named = FILE_NAME.test(run) || (BUILT_FILE.test(run) && /^\.(?:m?js|css|wasm)/.test(all.slice(at + run.length)));
    return run.length >= 40 || (/\d/.test(run) && !named) ? "<id>" : run;
  })
    .replace(/ {2,}/g, " ").trim().slice(0, most);
}

function checkFor(rule: Rule): Check {
  const types = rule.type === undefined ? [] : [rule.type].flat();
  const pattern = rule.pattern === undefined ? null : new RegExp(rule.pattern);
  const allowed: unknown = rule.enum ?? (rule["x-enum"] && Reflect.get(schema, rule["x-enum"]));
  return (value) => {
    if (value === null) return types.includes("null");
    if (types.length && !types.some((type) => isType[type](value))) return false;
    if ("const" in rule && value !== rule.const) return false;
    if (Array.isArray(value)) return !rule.items || value.every(checkFor(rule.items));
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
  // Text with a length of its own says what went wrong. Too much of it is cut, because the failure still counts.
  const clean = (name: string, value: unknown) => {
    const { maxLength, maxItems, items } = properties[name];
    if (Array.isArray(value)) return value.slice(-(maxItems ?? 0)).map((each) => scrub(each.replace(/\n/g, " "), items?.maxLength ?? MAX_TEXT));
    if (typeof value !== "string" || !free.has(name)) return value;
    return maxLength ? scrub(name === "stack" ? value : value.replace(/\n/g, " "), maxLength) : value.replace(/[^\x20-\x7e]/g, " ").slice(0, MAX_TEXT);
  };
  return (input: unknown): Event | null => {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
    const event: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(input)) {
      const check = checks.get(name);
      if (!check?.(value)) return null;
      event[name] = clean(name, value);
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
