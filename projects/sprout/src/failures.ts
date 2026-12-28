import { ApiError } from "./schemas";
import { json } from "./storage";

const ROUTE_WORDS = new Set([
  "api", "_admin", "app-manifest.json", "sprout", "blobs", "release", "speech", "brief", "cards", "corpus", "course-progress", "graph", "health",
  "known-words", "level-set", "lines", "open-bank", "phrase-packs", "prefs", "review", "saved-lines", "state",
  "tables", "tutor", "user-prefs", "words", "agent", "bites", "completions", "event", "export", "import", "ingest",
  "invite", "join", "known", "live", "membership", "progress", "reset", "save", "score", "status", "test",
]);
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const ERROR_NAMES = new Set([
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "URIError", "AggregateError", "ZodError", "AbortError", "TimeoutError",
]);
// Messages are only matched to pick one of these names. Their text is never logged.
const KINDS = [
  ["overloaded", /overloaded/i],
  ["object_reset", /durable object (?:reset|storage)|code was updated|storage caused object to be reset|internal error; reference/i],
  ["network", /network connection lost/i],
  ["sql_pattern", /pattern too complex/i],
  ["sql_constraint", /constraint failed|SQLITE_CONSTRAINT/],
  ["sql_schema", /no such (?:table|column)|has no column named|duplicate column name/i],
  ["sql", /SQLITE_|syntax error/],
  ["migration", /^Sprout migration \d+ was applied as/],
] as const;
const TRANSIENT_KINDS = new Set<string>(["overloaded", "object_reset", "network"]);

const field = (error: unknown, key: string): unknown =>
  typeof error === "object" && error !== null ? (error as Record<string, unknown>)[key] : undefined;

export function kindOf(error: unknown) {
  if (field(error, "overloaded") === true) return "overloaded";
  const message = typeof error === "string" ? error : field(error, "message");
  if (typeof message !== "string") return "unknown";
  return KINDS.find(([, pattern]) => pattern.test(message))?.[0] ?? "unknown";
}

export const isOverloaded = (error: unknown) => kindOf(error) === "overloaded";

export const isTransient = (error: unknown) => field(error, "retryable") === true || TRANSIENT_KINDS.has(kindOf(error));

export function routeOf(path: string): string {
  return path.split("/").map((part) => (part === "" || ROUTE_WORDS.has(part) ? part : ":id")).join("/");
}

function errorName(error: unknown): string {
  const name = field(error, "name");
  return typeof name === "string" && ERROR_NAMES.has(name) ? name : "Other";
}

/** Longer than the browser keeps repeating a read, for work that was already repeated here. */
export const READ_AGAIN_S = 5;

type Outcome = { status: number } | { retrying: true };

/** Every value logged is a fixed word, a number or a flag, so nothing a learner wrote can reach the log. */
export function logFailure(event: "request" | "startup" | "object", error: unknown, outcome: Outcome, request?: Request): void {
  console.error(
    JSON.stringify({
      event: `sprout_${event}_failed`,
      ...(request
        ? { method: METHODS.has(request.method) ? request.method : "OTHER", route: routeOf(new URL(request.url).pathname) }
        : {}),
      ...outcome,
      kind: kindOf(error),
      error: errorName(error),
      transient: isTransient(error),
    }),
  );
}

/** Counts tables that a learner made with the old SQL tool. They are not copied, so check these before the old classes are deleted. */
export function logExtraTables(object: "learner" | "table", count: number): void {
  console.warn(JSON.stringify({ event: "sprout_legacy_extra_tables", object, count }));
}

/** A browser repeats a read only when it may do so soon, so a longer wait means "this was already repeated". */
export function unavailable(retryAfterS = 1): Response {
  const response = json({ detail: "Sprout is restarting. Try again in a moment." }, 503);
  response.headers.set("Retry-After", String(retryAfterS));
  return response;
}

export function failureResponse(error: unknown, request: Request): Response {
  const response = isTransient(error) ? unavailable() : json({ detail: "Internal server error" }, 500);
  logFailure("request", error, { status: response.status }, request);
  return response;
}

/** A refusal keeps its own status and message. Anything else is an unexpected failure. */
export function errorResponse(error: unknown, request: Request): Response {
  return error instanceof ApiError ? json({ detail: error.message }, error.status) : failureResponse(error, request);
}

/** Opening storage only creates tables and applies each migration in a transaction, so a second try is safe. */
export function startTwice<T>(start: () => T): T {
  try {
    return start();
  } catch (error) {
    logFailure("startup", error, { retrying: true });
    return start();
  }
}

/**
 * A read gets one more try on a new stub. A write might have been saved already, so it never does.
 * Pass `caller` when `request` was rebuilt for the object, so the log names the route the browser asked for.
 */
export async function askObject(stub: () => Pick<Fetcher, "fetch">, request: Request, caller = request): Promise<Response> {
  const readOnly = request.method === "GET" && !request.headers.has("Upgrade");
  try {
    return await stub().fetch(request);
  } catch (error) {
    const repeat = readOnly && !isOverloaded(error);
    logFailure("object", error, repeat ? { retrying: true } : { status: 503 }, caller);
    if (!repeat) return unavailable(readOnly ? READ_AGAIN_S : 1);
  }
  try {
    return await stub().fetch(request);
  } catch (error) {
    logFailure("object", error, { status: 503 }, caller);
    return unavailable(READ_AGAIN_S);
  }
}
