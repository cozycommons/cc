export function ms(value: number | null | undefined): string {
  if (value === null || value === undefined) return "none";
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${Number((value / 1000).toFixed(value < 10_000 ? 2 : 1))} s`;
  const seconds = Math.round((value % 60_000) / 1000);
  return `${Math.floor(value / 60_000)} min${seconds ? ` ${seconds} s` : ""}`;
}

export const count = (value: number) => value.toLocaleString("en-US");
export const plural = (value: number, one: string, many = `${one}s`) => `${count(value)} ${value === 1 ? one : many}`;
export const short = (sha: string | null | undefined) => sha?.slice(0, 7) ?? "unknown";
export const clock = (at: string) => new Date(at).toLocaleTimeString("en-GB");
export const when = (at: string) => new Date(at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function ago(at: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}

const words: Record<string, string> = { http_4xx: "HTTP 4xx", http_5xx: "HTTP 5xx", js_error: "JavaScript error", auth_expired: "sign-in expired", rage_reloads: "reloads in a row" };
export const plain = (name: string | null | undefined) => (name ? words[name] ?? name.replaceAll("_", " ") : "");

/** What an event is about: a game, a route or a page. */
export const subject = ({ game, route, surface }: { game: string | null; route: string | null; surface: string }) =>
  route || (game === "_shelf" ? "Game list" : game) || surface;

// The same scale everywhere, so the target is always in the same place.
const [LEAST, MOST] = [100, 60_000];
export const TICKS = [100, 1000, 10_000, 60_000];
export const position = (value: number) => 100 * Math.log(Math.min(MOST, Math.max(LEAST, value)) / LEAST) / Math.log(MOST / LEAST);
