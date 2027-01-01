import { DAY, EVENT_DAYS, MINUTE, type Evidence, type Row } from "./rows";

/** Set with `wrangler secret put`. Without a topic failures are still kept, and `GET /v1/pager` says that nobody is told. */
export interface PagerEnv {
  PAGER_RELAY_KEY?: string;
  NTFY_TOPIC?: string;
  NTFY_TOKEN?: string;
  PAGER_FIXER_URL?: string;
}

export const PAGER = {
  repeatMs: 5 * MINUTE,
  /** When nobody signed in is among them, so a stranger cannot keep a phone ringing. */
  strangersRepeatMs: 30 * MINUTE,
  quietMs: 10 * MINUTE,
  retryMs: MINUTE / 2,
  longestRetryMs: 10 * MINUTE,
  confirmMs: 5 * MINUTE,
  fixesPerDay: 3,
  fixerTries: 3,
  mostLaunches: 100,
  /** Longer than an event may wait in a browser, so a late copy never pages twice. */
  rememberMs: (EVENT_DAYS + 1) * DAY,
};
export const NTFY_URL = "https://ntfy.sh/";

export const PAGES_SCHEMA = `
  CREATE TABLE pages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    opened_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    count INTEGER NOT NULL,
    told INTEGER NOT NULL,
    tried_at INTEGER,
    failed_sends INTEGER NOT NULL,
    fixer_at INTEGER,
    fixer_tries INTEGER NOT NULL,
    closed_at INTEGER,
    launches TEXT NOT NULL
  );
  CREATE TABLE paged (trace TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
`;

export interface Launch {
  trace: string; name: string; at: number; player: string | null; stage: string; error: string; code: string | null; build: string | null;
  surface: string; sure: boolean; evidence?: Evidence; delayed_from?: string;
}
export type Page = {
  id: number; opened_at: number; last_at: number; count: number; told: number; tried_at: number | null; failed_sends: number; delivery_error: string | null;
  fixer_at: number | null; fixer_tries: number; closed_at: number | null; launches: string;
};

/** Whether someone saw a failure screen. A photo code is only made for one, so leaving with a code counts too. */
export function sawFailure({ issue, outcome, shown, stuck, failed, trace }: Row) {
  if (!trace || shown.surface === "api" || shown.error_class === "offline" || outcome === "play_incident") return false;
  return stuck || failed || issue?.kind === "chunk" || issue?.kind === "integrity" || shown.photo_code !== null;
}

export const launchOf = ({ trace, name, player, build, shown, at }: Row, now: number): Launch => ({
  trace: trace ?? "", name: name || shown.surface, at: now, player, build, stage: shown.stage, error: shown.error_class ?? "unknown", code: shown.photo_code,
  ...(now - at > PAGER.confirmMs && { delayed_from: shown.at }),
  // Silence after the page came may still be a game that plays, so nobody is sent to fix it.
  surface: shown.surface, sure: shown.outcome !== "unsure", ...(shown.evidence && { evidence: shown.evidence }),
});

/** Signed-in failures of more than one player or game, close together. People signed out can page, but never start a fix. */
export function confirmed(launches: Launch[]) {
  const known = launches.filter(({ player, sure, surface, delayed_from }) => !delayed_from && player !== null && sure && surface !== "commons");
  return known.some(({ at }) => {
    const close = known.filter((each) => each.at >= at && each.at <= at + PAGER.confirmMs);
    const [players, names] = [new Set(close.map(({ player }) => player)), new Set(close.map(({ name }) => name))];
    return players.size >= 2 || (close.length >= 3 && names.size >= 2);
  });
}

const PROBES: Record<string, string> = {
  both: "server and game page answer", api_only: "server answers, game page does not", game_only: "game page answers, server does not", neither: "nothing answers",
};

function evidenceLine({ html_ms: html, probe, game_status: status, cover, nav_type: from, retries, page_age_s: age, browser, prior_paint: prior }: Evidence) {
  return [
    prior === undefined ? null : prior ? "previously painted" : "no previous paint recorded",
    browser, html === undefined && "no frame load recorded", probe && PROBES[probe], status !== undefined && status >= 400 && `game page said ${status}`,
    cover === "missing" && "picture missing", retries && `try ${retries + 1}`,
    from && !["navigate", "unknown"].includes(from) && `page opened by ${from}`, age !== undefined && `tab open ${Math.round(age / 60)} min`,
  ].filter(Boolean).join(", ");
}

export function failureMessage({ id, count, told }: Page, launches: Launch[]) {
  const names = Map.groupBy(launches, ({ name }) => name);
  const last = launches[launches.length - 1];
  const signedOut = launches.filter(({ player }) => player === null).length;
  return {
    title: launches.every((launch) => launch.delayed_from) ? "Earlier browser timestamps" : told ? `Still failing: ${count} loads` : `${last.name} ${last.sure ? "did not open" : "may not have opened"}`,
    message: [
      [...names].slice(0, 6).map(([name, list]) => `${name} ×${list.length}`).join(", "),
      `${last.error} in ${last.stage}${last.build ? `, build ${last.build.slice(0, 7)}` : ""}${signedOut ? `, ${signedOut} signed out` : ""}`,
      last.delayed_from && `Browser reported ${last.delayed_from}`,
      last.evidence && evidenceLine(last.evidence),
      last.code ? `cozy perf code ${last.code} · page ${id}` : `No photo code · page ${id}`,
    ].filter(Boolean).join("\n"),
    priority: confirmed(launches) ? 5 : launches.some(({ sure }) => sure) ? 4 : 3,
    tags: ["rotating_light"],
  };
}

/** Quiet is not proof of a fix: maybe nobody is playing. */
export const quietMessage = ({ id, count }: Page) => ({
  title: "No new failures for 10 minutes", message: `Page ${id} is closed after ${count} failed loads. Nobody may be playing, so this is not proof of a fix.`,
  priority: 2, tags: ["white_check_mark"],
});

/** When a page next has something to say. `tried_at` is the last try, sent or not. */
export function dueAt({ count, told, tried_at: tried, failed_sends: failed, last_at: last, launches }: Page) {
  const retry = failed && tried !== null ? tried + Math.min(PAGER.longestRetryMs, PAGER.retryMs * 2 ** (failed - 1)) : 0;
  if (count === told) return Math.max(last + PAGER.quietMs, retry);
  if (failed) return retry;
  const known = (JSON.parse(launches) as Launch[]).some(({ player }) => player !== null);
  return tried === null ? 0 : tried + (known ? PAGER.repeatMs : PAGER.strangersRepeatMs);
}

export const RELAY_URL = "https://api.cozycommons.dev/internal/perf/page";

export function canRelay(error: string) {
  return /^(?:timeout|network|invalid_receipt|http_429|http_5[0-9]{2})$/.test(error);
}

export async function signPage(key: string, envelope: object) {
  const encoder = new TextEncoder();
  const signer = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", signer, encoder.encode(JSON.stringify(envelope)));
  return Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, "0")).join("");
}
