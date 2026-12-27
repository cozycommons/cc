import { json } from "./storage";

const ROUTE_WORDS = new Set([
  "api", "_admin", "sprout", "blobs", "release", "speech", "brief", "cards", "corpus", "course-progress", "graph", "health",
  "known-words", "level-set", "lines", "open-bank", "phrase-packs", "prefs", "review", "saved-lines", "sql", "state",
  "tables", "tutor", "user-prefs", "words", "agent", "bites", "completions", "event", "export", "import", "ingest",
  "invite", "join", "known", "live", "membership", "progress", "save", "score", "status",
]);
const TRANSIENT = /durable object (?:reset|storage)|code was updated|network connection lost|storage caused object to be reset|internal error; reference|overloaded/i;

const has = (error: unknown, key: string) =>
  typeof error === "object" && error !== null && (error as Record<string, unknown>)[key] === true;

export const isOverloaded = (error: unknown) => has(error, "overloaded");

export const isTransient = (error: unknown) =>
  has(error, "retryable") || isOverloaded(error) || (error instanceof Error && TRANSIENT.test(error.message));

export function routeOf(path: string): string {
  return path.split("/").map((part) => (part === "" || ROUTE_WORDS.has(part) ? part : ":id")).join("/");
}

// SQLite and JSON errors can quote what the learner typed, so quoted, non-ASCII and token-like text is dropped.
export function safeMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error;
  return raw
    .replace(/"[^"]*"|'[^']*'|`[^`]*`/g, "[text]")
    .replace(/[^\x20-\x7e]+/g, "[text]")
    .replace(/\S+@\S+/g, "[text]")
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/[\w-]{25,}/g, (word) => (/^[A-Z_]+$/.test(word) ? word : "[id]"))
    .slice(0, 240);
}

export function logFailure(event: "request" | "startup" | "object", error: unknown, request?: Request): void {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  console.error(
    JSON.stringify({
      event: `sprout_${event}_failed`,
      ...(request ? { method: request.method, route: routeOf(new URL(request.url).pathname) } : {}),
      error: error instanceof Error ? error.name : typeof error,
      message: safeMessage(error),
      ...(typeof code === "string" || typeof code === "number" ? { code: String(code).slice(0, 60) } : {}),
      transient: isTransient(error),
    }),
  );
}

export function unavailable(): Response {
  const response = json({ detail: "Sprout is restarting. Try again in a moment." }, 503);
  response.headers.set("Retry-After", "1");
  return response;
}

export function failureResponse(error: unknown, request: Request): Response {
  logFailure("request", error, request);
  return isTransient(error) ? unavailable() : json({ detail: "Internal server error" }, 500);
}

/** Opening storage only creates tables and applies each migration in a transaction, so a second try is safe. */
export function startTwice<T>(start: () => T): T {
  try {
    return start();
  } catch (error) {
    logFailure("startup", error);
    return start();
  }
}

/** A read gets one more try on a new stub. A write might have been saved already, so it never does. */
export async function askObject(stub: () => Pick<Fetcher, "fetch">, request: Request): Promise<Response> {
  const repeatable = request.method === "GET" && !request.headers.has("Upgrade");
  try {
    return await stub().fetch(request);
  } catch (error) {
    logFailure("object", error, request);
    if (!repeatable || isOverloaded(error)) return unavailable();
  }
  try {
    return await stub().fetch(request);
  } catch (error) {
    logFailure("object", error, request);
    return unavailable();
  }
}
