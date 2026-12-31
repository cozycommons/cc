import { isSigned, readTicket, SIGNATURE_HEADER, usable, type Ticket } from "./auth";
import { COOP, isKind, summary, type CoopCaller, type Entry, type Refusal, type Role } from "./coop";
import { CALLER, type Env } from "./env";
import type { Caller } from "./hub";
import { isRecord } from "./protocol";

export { CoopIndexDO, CoopRoomDO } from "./coop";
export { ArcadeRoomHubDO } from "./hub";

const HEADERS = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const GAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const CODE = /^[A-Za-z0-9_-]{3,40}$/;
const USER = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const COOP_ROOM = /^\/v1\/coop\/rooms\/([^/]+)(?:\/(signal|ws))?$/;
const CODE_LETTERS = "abcdefghjkmnpqrstuvwxyz23456789";
const TURN_TOKEN_ID = /^[A-Za-z0-9_-]{8,128}$/;
const TURN_TTL_S = 3600;
const ICE_URL_SCHEME = /^(?:stuns?|turns?):/i;

interface IceServer { urls: string[]; username?: string; credential?: string }
const DEFAULT_ICE_SERVERS: readonly IceServer[] = [{ urls: ["stun:stun.cloudflare.com:3478"] }];

function sanitizeIceServers(raw: unknown): IceServer[] {
  const list = Array.isArray(raw) ? raw : isRecord(raw) ? [raw] : [];
  const servers: IceServer[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const rawUrls = typeof item.urls === "string" ? [item.urls] : Array.isArray(item.urls) ? item.urls : [];
    const urls = rawUrls.filter((u): u is string => typeof u === "string" && ICE_URL_SCHEME.test(u));
    if (!urls.length) continue;
    const entry: IceServer = { urls };
    if (typeof item.username === "string" && item.username) entry.username = item.username;
    if (typeof item.credential === "string" && item.credential) entry.credential = item.credential;
    servers.push(entry);
  }
  return servers;
}

async function iceServersFor(env: Env): Promise<IceServer[]> {
  const tokenId = env.CLOUDFLARE_TURN_TOKEN_ID?.trim() ?? "";
  const apiToken = env.CLOUDFLARE_TURN_API_TOKEN?.trim() ?? "";
  if (!tokenId || !apiToken || !TURN_TOKEN_ID.test(tokenId)) {
    return DEFAULT_ICE_SERVERS.map((s) => ({ urls: [...s.urls] }));
  }
  try {
    const response = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${tokenId}/credentials/generate-ice-servers`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl: TURN_TTL_S }),
      redirect: "manual",
    });
    if (!response.ok) return DEFAULT_ICE_SERVERS.map((s) => ({ urls: [...s.urls] }));
    const body: unknown = await response.json();
    const servers = isRecord(body) ? sanitizeIceServers(body.iceServers) : [];
    if (servers.length) return servers;
  } catch {
    // Graceful STUN-only fallback; never surface or log TURN credentials.
  }
  return DEFAULT_ICE_SERVERS.map((s) => ({ urls: [...s.urls] }));
}

type Headers = Record<string, string>;
const json = (body: unknown, status = 200, headers: Headers = {}) => Response.json(body, { status, headers: { ...HEADERS, ...headers } });
const refuse = (status: number, detail: string, headers: Headers = {}) => json({ detail }, status, headers);
const answer = (reply: { ok: unknown } | { refused: Refusal }, cors: Headers) => (
  "refused" in reply ? refuse(reply.refused.status, reply.refused.detail, cors) : json(reply.ok, 200, cors));
const answerWith = (reply: { ok: Record<string, unknown> } | { refused: Refusal }, cors: Headers, extra: Record<string, unknown>) => (
  "refused" in reply ? refuse(reply.refused.status, reply.refused.detail, cors) : json({ ...reply.ok, ...extra }, 200, cors));

const isUpgrade = (request: Request) => request.headers.get("Upgrade")?.toLowerCase() === "websocket";
const within = async (env: Env, key: string) => !env.REQUESTS || (await env.REQUESTS.limit({ key })).success;
const SLOW_DOWN = "Too many requests";

/** The page's origin, when it is one of ours. Outside a browser it proves nothing, so everything also needs a ticket. */
function allowedOrigin(request: Request, allowed: string) {
  const origin = request.headers.get("Origin");
  return origin && allowed.split(",").some((each) => each.trim() === origin) ? origin : null;
}

async function readBody(request: Request, most: number): Promise<string | null> {
  if (Number(request.headers.get("Content-Length") ?? 0) > most) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > most) return null;
    chunks.push(chunk);
  }
  return new TextDecoder().decode(await new Blob(chunks).arrayBuffer());
}

function readJson(text: string, fields: string[]) {
  try {
    const body: unknown = JSON.parse(text);
    return isRecord(body) && Object.keys(body).every((key) => fields.includes(key)) ? body : null;
  } catch {
    return null;
  }
}

/** Hands a checked socket to an object. The object sees only what is set here, never a header of the client's. */
const connect = (stub: { fetch(request: Request): Promise<Response> }, path: string, caller: Caller | CoopCaller) => (
  stub.fetch(new Request(`https://rooms${path}`, { headers: { Upgrade: "websocket", [CALLER]: JSON.stringify(caller) } })));

async function roomSocket(request: Request, env: Env, url: URL, secret: string) {
  if (!isUpgrade(request)) return refuse(426, "WebSocket required", { Upgrade: "websocket" });
  if (!allowedOrigin(request, env.ROOM_ORIGINS)) return refuse(403, "Origin not allowed");
  // A page cannot set a header on a WebSocket, and a movie only gives Ruffle an address, so the ticket is in the query.
  const ticket = await readTicket(url.searchParams.get("ticket"), "room", secret, Date.now());
  if (!ticket) return refuse(401, "Ticket required");
  if (!await within(env, ticket.sub)) return refuse(429, SLOW_DOWN, { "Retry-After": "60" });
  return connect(env.ROOMS.getByName("hub"), url.pathname.slice("/v1/rooms".length), { user: ticket.sub, sid: ticket.sid, guest: ticket.guest });
}

async function held(request: Request, env: Env, url: URL, secret: string) {
  if (request.method !== "GET") return refuse(405, "Method not allowed", { Allow: "GET" });
  if (!await isSigned(request.headers.get(SIGNATURE_HEADER), secret, "GET", url.pathname + url.search, "", Date.now())) return refuse(401, "Signature required");
  const user = url.searchParams.get("user_id") ?? "";
  if (!USER.test(user)) return refuse(422, "user_id must be a UUID");
  return json({ room: await env.ROOMS.getByName("hub").held(user) });
}

async function createRoom(request: Request, env: Env, ticket: Ticket, cors: Headers) {
  const raw = await readBody(request, 1024);
  if (raw === null) return refuse(413, "Too large", cors);
  const body = readJson(raw, ["game_id", "room"]);
  const code = body?.room ?? Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => CODE_LETTERS[byte % CODE_LETTERS.length]).join("");
  if (!body || typeof body.game_id !== "string" || !GAME.test(body.game_id) || typeof code !== "string" || !CODE.test(code)) return refuse(422, "Invalid co-op room", cors);
  if (body.game_id !== ticket.game) return refuse(403, "This ticket is for another game", cors);
  const now = Date.now();
  const entry: Entry = { code, game: ticket.game, host: ticket.sub, name: ticket.name || "Player", guest: null, createdAt: now, touchedAt: now, signals: 0 };
  const index = env.COOP_INDEX.getByName("index");
  const reserved = await index.reserve(entry);
  if ("refused" in reserved) return answer(reserved, cors);
  try {
    const opened = await env.COOP.getByName(`coop:${code}`).open(entry);
    return "refused" in opened ? answer(opened, cors) : json(summary(entry), 200, cors);
  } catch (error) {
    await index.release(code, entry.createdAt);
    throw error;
  }
}

const isRole = (value: string | null): value is Role => value === "host" || value === "guest";

/** As int() with a floor of 0 reads it, or null. */
function readSince(query: URLSearchParams) {
  const raw = query.get("since") ?? "0";
  return /^-?\d{1,9}$/.test(raw) ? Math.max(0, Number(raw)) : null;
}

async function signal(request: Request, env: Env, url: URL, code: string, ticket: Ticket, cors: Headers) {
  const room = env.COOP.getByName(`coop:${code}`);
  if (request.method === "GET") {
    const role = url.searchParams.get("for") ?? url.searchParams.get("recipient") ?? "guest";
    const since = readSince(url.searchParams);
    if (!isRole(role) || since === null) return refuse(400, "Invalid recipient", cors);
    const reply = await room.poll(ticket.sub, role, since);
    const wantIce = url.searchParams.get("ice");
    if (wantIce === "1" || wantIce === "true") {
      return answerWith(reply, cors, { ice_servers: await iceServersFor(env) });
    }
    return answer(reply, cors);
  }
  const raw = await readBody(request, COOP.signalBytes);
  if (raw === null) return refuse(413, "Co-op signal exceeds size limit", cors);
  const body = readJson(raw, ["room", "from", "kind", "payload"]);
  const { from, kind, payload = null } = body ?? {};
  if (!body || (body.room !== undefined && body.room !== code) || typeof from !== "string" || !isRole(from) || !isKind(kind)
    || (payload !== null && !isRecord(payload))) return refuse(422, "Invalid co-op signal", cors);
  const reply = await room.post(ticket.sub, { from, kind, payload });
  return "refused" in reply ? answer(reply, cors) : json({ ok: true, seq: reply.ok }, 200, cors);
}

async function closeRoom(env: Env, code: string, ticket: Ticket, cors: Headers) {
  const reply = await env.COOP.getByName(`coop:${code}`).close(ticket.sub);
  if ("refused" in reply) return answer(reply, cors);
  return new Response(null, { status: 204, headers: { ...HEADERS, ...cors } });
}

async function coopSocket(request: Request, env: Env, url: URL, code: string, secret: string) {
  if (!isUpgrade(request)) return refuse(426, "WebSocket required", { Upgrade: "websocket" });
  const ticket = await readTicket(url.searchParams.get("ticket"), "coop", secret, Date.now());
  if (!ticket) return refuse(401, "Ticket required");
  if (!await within(env, ticket.sub)) return refuse(429, SLOW_DOWN, { "Retry-After": "60" });
  const role = url.searchParams.get("role");
  const since = readSince(url.searchParams);
  if (!isRole(role) || since === null) return refuse(400, "Invalid role");
  return connect(env.COOP.getByName(`coop:${code}`), "/ws", { user: ticket.sub, role, since });
}

async function coop(request: Request, env: Env, url: URL, secret: string, cors: Headers) {
  const [, code, action] = COOP_ROOM.exec(url.pathname) ?? [];
  if (!code && url.pathname !== "/v1/coop/rooms") return refuse(404, "Not found", cors);
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: {
      ...cors, "Access-Control-Allow-Methods": "GET, POST, DELETE", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "86400",
    } });
  }
  if (code && !CODE.test(code)) return refuse(400, "Invalid room code", cors);
  if (action === "ws") return coopSocket(request, env, url, code, secret);
  if (code && !action) {
    if (request.method !== "DELETE") return refuse(405, "Method not allowed", { ...cors, Allow: "DELETE" });
  } else if (request.method !== "GET" && request.method !== "POST") {
    return refuse(405, "Method not allowed", { ...cors, Allow: "GET, POST" });
  }
  if (!code && request.method === "GET") {
    // The one call with no ticket, as in the Commons API: the lobby of a signed-out page shows open rooms.
    if (!await within(env, `address:${request.headers.get("CF-Connecting-IP") ?? ""}`)) return refuse(429, SLOW_DOWN, { ...cors, "Retry-After": "60" });
    const game = url.searchParams.get("game_id");
    if (game !== null && !GAME.test(game)) return refuse(400, "Invalid game_id", cors);
    return json({ rooms: await env.COOP_INDEX.getByName("index").list(game) }, 200, cors);
  }
  const bearer = /^Bearer (\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  const ticket = await readTicket(bearer, "coop", secret, Date.now());
  if (!ticket) return refuse(401, "Ticket required", { ...cors, "WWW-Authenticate": "Bearer" });
  if (!await within(env, ticket.sub)) return refuse(429, SLOW_DOWN, { ...cors, "Retry-After": "60" });
  if (code && !action) return closeRoom(env, code, ticket, cors);
  return code ? signal(request, env, url, code, ticket, cors) : createRoom(request, env, ticket, cors);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === "/v1/health") return request.method === "GET" ? json({ ok: true, app: "arcade-rooms" }) : refuse(405, "Method not allowed", { Allow: "GET" });
    const secret = usable(env.ARCADE_ROOMS_SECRET);
    if (!secret) return refuse(503, "Not set up", { "Retry-After": "3600" });
    let cors: Headers = {};
    try {
      if (pathname === "/v1/rooms/socket" || pathname === "/v1/rooms/stream") return await roomSocket(request, env, url, secret);
      if (pathname === "/v1/rooms/held") return await held(request, env, url, secret);
      if (!pathname.startsWith("/v1/coop/")) return refuse(404, "Not found");
      const origin = allowedOrigin(request, env.ALLOWED_ORIGINS);
      if (!origin) return refuse(403, "Origin not allowed", { Vary: "Origin" });
      cors = { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
      return await coop(request, env, url, secret, cors);
    } catch (error) {
      // The message can hold what someone sent, so only the kind of error is written down.
      console.error("Arcade rooms request failed", error instanceof Error ? error.name : "unknown");
      return refuse(503, "Try again later", { ...cors, "Retry-After": "5" });
    }
  },
} satisfies ExportedHandler<Env>;
