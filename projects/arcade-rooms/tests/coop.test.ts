import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterAll, assert, beforeAll, describe, expect, test } from "vitest";
import { isRecord } from "../src/protocol";
import { API, COMMONS, PLAY, sleep, start, ticket, type Json, type Socket } from "./runtime";
import { exchanges } from "./vectors.json";

let world: Awaited<ReturnType<typeof start>>;
beforeAll(async () => { world = await start(); }, 60_000);
afterAll(async () => { await world?.stop(); });

const GAME = "boxhead-2play";
const pass = (user: string, game = GAME) => ticket({ kind: "coop", sub: user, game });
let made = 0;
const fresh = () => `room-${(made += 1)}`;

async function call(user: string | null, path: string, body?: unknown, extra: Json = {}) {
  const response = await world.send(path, {
    method: body === undefined ? "GET" : "POST", ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    headers: { Origin: COMMONS, ...(user === null ? {} : { Authorization: `Bearer ${pass(user)}` }), ...extra },
  });
  return { status: response.status, body: await response.json() as Json, headers: response.headers };
}
const create = (user: string, code?: string, game = GAME) => call(null, "/v1/coop/rooms",
  { game_id: game, ...(code ? { room: code } : {}) }, { Authorization: `Bearer ${pass(user, game)}` });
const post = (user: string, code: string, from: string, kind = "ice", payload: unknown = { candidate: "c" }) => call(user, `/v1/coop/rooms/${code}/signal`, { from, kind, payload });
const poll = (user: string, code: string, role = "guest", since = 0) => call(user, `/v1/coop/rooms/${code}/signal?for=${role}&since=${since}`);
const listed = async (query = "") => (await call(null, `/v1/coop/rooms${query}`)).body.rooms.map(({ room }: Json) => room);
const socket = (user: string, code: string, role: string, since = 0): Promise<Socket> => (
  world.open(`/v1/coop/rooms/${code}/ws?ticket=${pass(user)}&role=${role}&since=${since}`, { Origin: COMMONS }));

describe("setup", () => {
  const file = (relative: string) => readFileSync(join(import.meta.dirname, relative), "utf8");

  test("the Worker has its own name and never stands behind the edge", () => {
    const { config, error } = ts.parseConfigFileTextToJson("wrangler.jsonc", file("../wrangler.jsonc"));
    expect(error).toBeUndefined();
    expect(config).toMatchObject({
      name: "cc-arcade-rooms", workers_dev: false, preview_urls: false, routes: [{ pattern: "arcade-rooms.cozycommons.dev", custom_domain: true }],
      migrations: [{ tag: "v1", new_sqlite_classes: ["ArcadeRoomHubDO", "CoopRoomDO", "CoopIndexDO"] }],
      vars: { ALLOWED_ORIGINS: `${COMMONS},${PLAY}`, ROOM_ORIGINS: `${COMMONS},${PLAY},${API}`, COMMONS_CALLBACK_URL: "https://api.cozycommons.dev/arcade/rooms/internal/match-result" },
    });
    expect(config.services).toBeUndefined();
    for (const edge of ["../../../infra/apps/edge/wrangler.jsonc", "../../../infra/apps/edge/apps.json"]) expect(file(edge)).not.toMatch(/arcade-rooms/);
  });

  test("health needs no secret and no object, and every other route needs the secret", async () => {
    for (const name of ["unset", "weak"]) {
      const health = await world.send("/v1/health", {}, name);
      expect([health.status, await health.json()]).toEqual([200, { ok: true, app: "arcade-rooms" }]);
      for (const path of ["/", "/v1/rooms/socket", "/v1/rooms/stream", "/v1/rooms/held", "/v1/coop/rooms", "/v1/coop/rooms/abc/signal", "/v1/coop/rooms/abc/ws"]) {
        expect([path, (await world.send(path, { headers: { Origin: COMMONS } }, name)).status]).toEqual([path, 503]);
      }
    }
  });

  test("other paths and methods are not there", async () => {
    for (const path of ["/", "/v1", "/v2/health", "/v1/rooms", "/v1/rooms/hub", "/v1/coop", "/v1/coop/rooms/abc/signal/x"]) {
      expect([path, (await world.send(path, { headers: { Origin: COMMONS } })).status]).toEqual([path, 404]);
    }
    expect((await world.send("/v1/health", { method: "POST" })).status).toBe(405);
    expect((await world.send("/v1/coop/rooms", { method: "DELETE", headers: { Origin: COMMONS } })).status).toBe(405);
    const getRoom = await world.send("/v1/coop/rooms/abc", { headers: { Origin: COMMONS } });
    expect([getRoom.status, getRoom.headers.get("Allow")]).toEqual([405, "DELETE"]);
  });

  test("only our pages may call, and a preflight tells them how", async () => {
    for (const Origin of ["https://evil.test", "null", "https://cozycommons.dev.evil.test", API]) {
      const refused = await world.send("/v1/coop/rooms", { headers: { Origin } });
      expect([refused.status, refused.headers.get("Access-Control-Allow-Origin")]).toEqual([403, null]);
    }
    expect((await world.send("/v1/coop/rooms")).status).toBe(403);
    for (const Origin of [COMMONS, PLAY]) {
      const preflight = await world.send("/v1/coop/rooms/abc/signal", { method: "OPTIONS", headers: { Origin, "Access-Control-Request-Method": "POST" } });
      expect(preflight.status).toBe(204);
      expect(Object.fromEntries(preflight.headers)).toMatchObject({
        "access-control-allow-origin": Origin, "access-control-allow-methods": "GET, POST, DELETE", "access-control-allow-headers": "Authorization, Content-Type", vary: "Origin",
      });
      expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    }
  });
});

test("co-op HTTP exchanges match the Commons API", async () => {
  const created = new Map<string, number>();
  for (const { user, method, path, body, status, expect: expected } of exchanges) {
    const headers: Record<string, string> = { Origin: COMMONS };
    if (user) headers.Authorization = `Bearer ${ticket({ kind: "coop", sub: user, game: "contract-game", name: "Player" })}`;
    const response = await world.send(`/v1${path}`, { method, headers, body: JSON.stringify(body) });
    expect(response.status, `${user} ${method} ${path}`).toBe(status);
    if (status === 204) expect(await response.text()).toBe("");
    if (expected) {
      const actual = await response.json();
      if (expected.room) {
        assert(isRecord(actual) && typeof actual.created_at === "number");
        expect(Number.isInteger(actual.created_at)).toBe(true);
        expect(Math.abs(actual.created_at - Date.now() / 1000)).toBeLessThanOrEqual(5);
        created.set(expected.room, actual.created_at);
        expect(actual).toEqual({ ...expected, created_at: actual.created_at });
      } else if (expected.rooms) {
        expect(actual).toEqual({ rooms: expected.rooms.map(room => ({ ...room, created_at: created.get(room.room) })) });
      } else {
        expect(actual).toEqual(expected);
      }
    }
  }
});

describe("signals", () => {
  test("a host and a guest exchange theirs, and nobody sees their own", async () => {
    const [host, guest, code] = [randomUUID(), randomUUID(), fresh()];
    const created = await create(host, code);
    expect(created).toMatchObject({ status: 200, body: { room: code, game_id: GAME, host_name: "Sam", signals: 0 } });
    expect(created.headers.get("Access-Control-Allow-Origin")).toBe(COMMONS);
    expect(await listed(`?game_id=${GAME}`)).toContain(code);
    expect(await listed("?game_id=another-game")).toEqual([]);
    expect((await post(host, code, "host", "offer", { sdp: "v=0" })).body).toEqual({ ok: true, seq: 1 });
    await post(host, code, "host");
    expect((await poll(host, code, "host")).body).toEqual({ messages: [], next: 2 });
    const first = await poll(guest, code);
    expect(first.body).toEqual({ next: 2, messages: [{ from: "host", kind: "offer", payload: { sdp: "v=0" } }, { from: "host", kind: "ice", payload: { candidate: "c" } }] });
    expect(first.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await listed()).not.toContain(code);
    await post(guest, code, "guest", "answer", { sdp: "v=ans" });
    expect((await poll(host, code, "host", 2)).body).toEqual({ messages: [{ from: "guest", kind: "answer", payload: { sdp: "v=ans" } }], next: 3 });
  });

  test("seats belong to the first who takes them, and only a ticket says who that is", async () => {
    const [host, guest, eve, code] = [randomUUID(), randomUUID(), randomUUID(), fresh()];
    for (const Authorization of ["", "Bearer x", `Bearer ${ticket({ sub: host })}`, `Bearer ${ticket({ kind: "coop", sub: host, exp: 1 })}`]) {
      expect((await call(null, "/v1/coop/rooms", { game_id: GAME }, { Authorization })).status).toBe(401);
    }
    await create(host, code);
    expect((await poll(host, code)).status).toBe(403);
    expect((await post(guest, code, "guest", "answer")).status).toBe(200);
    expect((await create(eve, code)).status).toBe(409);
    for (const role of ["host", "guest"]) {
      expect((await poll(eve, code, role)).status).toBe(403);
      expect((await post(eve, code, role)).status).toBe(403);
    }
    const contested = fresh();
    await create(host, contested);
    const statuses = await Promise.all([guest, eve, randomUUID()].map(async (user) => (await poll(user, contested)).status));
    expect(statuses.toSorted()).toEqual([200, 403, 403]);
  });

  test("one guest gets the seat even while the index gives it to everybody", async () => {
    // It forgets each room at once, so every claim finds the seat free.
    await world.index().setLimits({ idleMs: -1000 });
    try {
      const code = fresh();
      await create(randomUUID(), code);
      const guests = Array.from({ length: 4 }, () => randomUUID());
      // All of them wait for the index together.
      expect(await world.coopRoom(code).seatAll(guests)).toEqual([200, 403, 403, 403]);
      expect((await post(guests[0], code, "guest", "answer")).status).toBe(200);
      expect((await post(guests[3], code, "guest", "answer")).status).toBe(403);
      // The same guest twice at once is one guest.
      const other = fresh();
      await create(randomUUID(), other);
      expect(await world.coopRoom(other).seatAll([guests[0], guests[0]])).toEqual([200, 200]);
    } finally {
      await world.index().setLimits({ idleMs: 900_000 });
    }
  });

  test("a late word from a room neither empties its seat in the index nor touches a newer room", async () => {
    const [host, guest, eve, code] = [randomUUID(), randomUUID(), randomUUID(), fresh()];
    const createdAt = Date.now() - 16 * 60_000;
    const entry = { code, game: GAME, host, name: "Sam", guest: null, createdAt, touchedAt: Date.now(), signals: 0 };
    const index = world.index();
    await index.report(entry);
    expect(await index.claim(entry, guest)).toEqual({ ok: true });
    await index.report({ ...entry, signals: 4 });
    expect(await index.claim(entry, eve)).toMatchObject({ refused: { status: 403 } });
    expect(await listed()).not.toContain(code);

    const newer = { ...entry, host: eve, createdAt: createdAt + 1 };
    await index.report(newer);
    expect(await listed()).toContain(code);
    await index.report({ ...entry, guest });
    await index.release(code, createdAt);
    expect(await index.claim(entry, guest)).toMatchObject({ refused: { status: 404 } });
    expect(await listed()).toContain(code);
    await index.release(code, createdAt + 1);
    expect(await listed()).not.toContain(code);
    await index.report(newer);
    expect(await listed()).not.toContain(code);
    await index.report({ ...entry, createdAt: createdAt + 2 });
    expect(await listed()).toContain(code);
  });

  test("a failed close cannot hide the new invite or put the old one back in the lobby", async () => {
    const [host, previous, replacement] = [randomUUID(), fresh(), fresh()];
    expect((await create(host, previous)).status).toBe(200);
    const room = world.coopRoom(previous);
    await room.breakClose();
    expect((await create(host, replacement)).status).toBe(200);
    await room.ring();
    const lobby = await listed();
    expect(lobby).toContain(replacement);
    expect(lobby).not.toContain(previous);
  });

  test("what is refused neither takes the seat nor enters the room", async () => {
    const [host, guest, eve, code] = [randomUUID(), randomUUID(), randomUUID(), fresh()];
    await create(host, code);
    const path = `/v1/coop/rooms/${code}/signal`;
    expect((await post(eve, code, "guest", "ice", { candidate: "é".repeat(17_000) })).status).toBe(413);
    for (const body of ["nope", { from: "guest", kind: "shout" }, { from: "eve", kind: "ice" }, { from: "guest", kind: "ice", payload: "x" }, { from: "guest", kind: "ice", room: "another" }, { from: "guest", kind: "ice", user: host }]) {
      expect((await call(eve, path, body)).status).toBe(422);
    }
    for (const query of ["?for=eve", "?since=x"]) expect((await call(eve, path + query)).status).toBe(400);
    expect((await poll(eve, "never-made")).status).toBe(404);
    expect((await poll(guest, code)).body).toEqual({ messages: [], next: 0 });
    for (const body of [{}, { game_id: "NOT A GAME" }, { game_id: GAME, room: "a b" }, { game_id: GAME, host }]) expect((await call(host, "/v1/coop/rooms", body)).status).toBe(422);
    expect((await call(host, "/v1/coop/rooms", { game_id: "another-game" })).status).toBe(403);
    expect(await world.coopRoom("never-made").size()).toBe(0);
  });

  test("each player has five rooms, and a room 256 signals", async () => {
    const [host, guest, code] = [randomUUID(), randomUUID(), fresh()];
    await create(host, code);
    for (let count = 1; count < 5; count += 1) expect((await create(host, fresh(), `game-${count}`)).status).toBe(200);
    expect((await create(host, fresh(), "sixth")).status).toBe(429);
    expect((await create(host, fresh(), "game-1")).status).toBe(200);
    const other = (await create(guest)).body.room;
    expect(other).toMatch(/^[a-z0-9]{8}$/);
    expect((await poll(host, other)).status).toBe(429);
    await world.coopRoom(code).setLimits({ signals: 3 });
    for (let seq = 1; seq <= 3; seq += 1) expect((await post(host, code, "host")).body.seq).toBe(seq);
    expect((await post(host, code, "host")).status).toBe(429);
    try {
      await world.index().setLimits({ rooms: 1 });
      expect((await create(randomUUID())).status).toBe(503);
      expect((await create(host, fresh())).status).toBe(503);
      await world.index().setLimits({ rooms: 200, roomsPerUser: 4 });
      expect((await create(host, fresh())).status).toBe(429);
    } finally {
      await world.index().setLimits({ rooms: 200, roomsPerUser: 5 });
    }
  });
});

describe("signals over a socket", () => {
  test("reopening a game retires only that host's old room, sockets and alarm", async () => {
    const [host, other, code, neighbor, different, replacement] = [randomUUID(), randomUUID(), fresh(), fresh(), fresh(), fresh()];
    await create(host, code);
    await create(other, neighbor);
    await create(host, different, "another-game");
    expect(await listed()).toContain(code);
    const room = world.coopRoom(code);
    expect(await room.getAlarm()).toBeGreaterThan(0);
    const hostWs = await socket(host, code, "host");
    const guestWs = await socket(randomUUID(), code, "guest");
    await Promise.all([hostWs.next(), guestWs.next()]);
    hostWs.send({ t: "signal", kind: "ice", id: "first" });
    expect(await hostWs.next()).toMatchObject({ t: "ack", seq: 1 });
    expect(await guestWs.next()).toMatchObject({ t: "signal", seq: 1 });
    await guestWs.quiet();

    expect((await create(host, replacement)).status).toBe(200);
    await Promise.all([hostWs.closes(4410), guestWs.closes(4410)]);
    expect(await room.size()).toBe(0);
    expect(await room.getAlarm()).toBeNull();
    expect((await poll(host, code, "host")).status).toBe(404);
    const lobby = await listed();
    expect(lobby).not.toContain(code);
    expect(lobby).toEqual(expect.arrayContaining([replacement, neighbor, different]));
    expect((await poll(other, neighbor, "host")).status).toBe(200);
    expect((await poll(host, different, "host")).status).toBe(200);
  });

  test("they arrive at once, through hibernation, and mix with polling", async () => {
    const [host, guest, code] = [randomUUID(), randomUUID(), fresh()];
    await create(host, code);
    const one = await socket(host, code, "host");
    expect(await one.next()).toEqual({ t: "hello", role: "host", next: 0 });
    one.send({ t: "signal", id: "a", kind: "offer", payload: { sdp: "v=0" } });
    expect(await one.next()).toEqual({ t: "ack", id: "a", seq: 1 });
    const two = await socket(guest, code, "guest");
    expect(await two.next()).toEqual({ t: "hello", role: "guest", next: 1 });
    expect(await two.next()).toEqual({ t: "signal", seq: 1, from: "host", kind: "offer", payload: { sdp: "v=0" } });
    await world.evictCoop(code);
    two.send({ t: "signal", kind: "answer", payload: { sdp: "v=ans" } });
    expect(await one.next()).toEqual({ t: "signal", seq: 2, from: "guest", kind: "answer", payload: { sdp: "v=ans" } });
    expect(await two.next()).toEqual({ t: "ack", id: null, seq: 2 });
    await post(host, code, "host");
    expect(await two.next()).toMatchObject({ t: "signal", seq: 3, kind: "ice" });
    one.send('{"t":"ping"}');
    expect(await one.next()).toEqual({ t: "pong" });

    const newer = await socket(guest, code, "guest", 3);
    expect(await newer.next()).toMatchObject({ t: "hello", next: 3 });
    await two.closes(4409);
    for (const [bad, reason] of [["not json", 4400], [{ t: "signal", kind: "shout" }, 4400], [{ t: "signal", kind: "ice", payload: { x: "é".repeat(17_000) } }, 4413]] as const) {
      const again = await socket(guest, code, "guest", 3);
      await again.next();
      again.send(bad);
      await again.closes(reason);
    }
  });

  test("an interrupted replay resumes after the last signal, even when hello advertised more", async () => {
    const [host, guest, code] = [randomUUID(), randomUUID(), fresh()];
    await create(host, code);
    await post(host, code, "host", "offer", { sdp: "pending" });
    await post(host, code, "host", "ice");
    const first = await socket(guest, code, "guest");
    expect(await first.next()).toEqual({ t: "hello", role: "guest", next: 2 });
    first.discard();

    const retry = await socket(guest, code, "guest", 0);
    expect(await retry.next()).toEqual({ t: "hello", role: "guest", next: 2 });
    expect(await retry.next()).toMatchObject({ t: "signal", kind: "offer", seq: 1, payload: { sdp: "pending" } });
    retry.discard();

    const rest = await socket(guest, code, "guest", 1);
    expect(await rest.next()).toEqual({ t: "hello", role: "guest", next: 2 });
    expect(await rest.next()).toMatchObject({ t: "signal", kind: "ice", seq: 2 });
    rest.discard();
  });

  test("the same checks guard it", async () => {
    const [host, eve, code] = [randomUUID(), randomUUID(), fresh()];
    await create(host, code);
    const upgrade = async (query: string, headers: Json = { Origin: COMMONS }) => (await world.send(`/v1/coop/rooms/${code}/ws${query}`, { headers: { Upgrade: "websocket", ...headers } })).status;
    expect(await upgrade(`?ticket=${pass(host)}&role=host`, { Origin: "https://evil.test" })).toBe(403);
    expect(await upgrade("?role=host")).toBe(401);
    expect(await upgrade(`?ticket=${ticket({ sub: host })}&role=host`)).toBe(401);
    expect(await upgrade(`?ticket=${pass(host)}&role=king`)).toBe(400);
    expect(await upgrade(`?ticket=${pass(eve)}&role=host`)).toBe(403);
    expect((await world.send(`/v1/coop/rooms/${code}/ws?ticket=${pass(host)}&role=host`, { headers: { Origin: COMMONS } })).status).toBe(426);
  });
});

describe("rooms that nobody uses", () => {
  test("an idle room closes, forgets everything and leaves the lobby, and its code is free again", async () => {
    const [host, code] = [randomUUID(), fresh()];
    await create(host, code);
    const one = await socket(host, code, "host");
    await one.next();
    await one.quiet();
    await world.coopRoom(code).ring();
    expect(await listed()).toContain(code);
    await world.coopRoom(code).setLimits({ idleMs: 100 });
    await sleep(150);
    expect((await poll(host, code, "host")).status).toBe(404);
    await world.coopRoom(code).ring();
    await one.closes(4408);
    expect(await world.coopRoom(code).size()).toBe(0);
    expect(await listed()).not.toContain(code);
    expect((await create(randomUUID(), code)).status).toBe(200);
  });

  test("a code used again before the alarm rings starts with nothing of the old room", async () => {
    const [host, guest, next, other, code] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), fresh()];
    await create(host, code);
    const old = await socket(guest, code, "guest");
    await old.next();
    for (let count = 0; count < 3; count += 1) await post(host, code, "host", "offer", { sdp: "old" });
    await old.next();
    await world.coopRoom(code).setLimits({ idleMs: 100 });
    await world.index().setLimits({ idleMs: 100 });
    await sleep(200);
    expect((await create(next, code)).status).toBe(200);
    await world.coopRoom(code).setLimits({ idleMs: 900_000 });
    await world.index().setLimits({ idleMs: 900_000 });
    expect(await world.coopRoom(code).size()).toBe(1);
    expect((await poll(host, code, "host")).status).toBe(403);
    expect((await poll(other, code)).body).toEqual({ messages: [], next: 0 });
    expect((await post(next, code, "host", "offer", { sdp: "new" })).body.seq).toBe(1);
    expect((await poll(other, code)).body).toEqual({ messages: [{ from: "host", kind: "offer", payload: { sdp: "new" } }], next: 1 });
    expect((await poll(guest, code)).status).toBe(403);
  });

  test("the index forgets stale rooms by itself, and a live room repairs it", async () => {
    const [host, code] = [randomUUID(), fresh()];
    await create(host, code);
    await world.index().setLimits({ idleMs: 50 });
    await sleep(80);
    expect(await listed()).not.toContain(code);
    await world.index().setLimits({ idleMs: 900_000 });
    expect((await create(randomUUID(), code)).status).toBe(409);
    expect(await listed()).toContain(code);
    expect((await poll(host, code, "host")).status).toBe(200);
  });

  test("only the host can close a room with DELETE, shutting active sockets and releasing the lobby", async () => {
    const [host, guest, eve, code] = [randomUUID(), randomUUID(), randomUUID(), fresh()];
    await create(host, code);
    const del = (user: string, room: string) => world.send(`/v1/coop/rooms/${room}`, {
      method: "DELETE",
      headers: { Origin: COMMONS, Authorization: `Bearer ${pass(user)}` },
    });
    const hostWs = await socket(host, code, "host");
    await hostWs.next();
    await hostWs.quiet();
    const guestWs = await socket(guest, code, "guest");
    await guestWs.next();
    await guestWs.quiet();

    expect((await del(guest, code)).status).toBe(403);
    expect((await del(eve, code)).status).toBe(403);
    expect((await poll(host, code, "host")).status).toBe(200);

    const closed = await del(host, code);
    expect([closed.status, closed.headers.get("Access-Control-Allow-Origin")]).toEqual([204, COMMONS]);
    await hostWs.closes(4410);
    await guestWs.closes(4410);
    expect(await world.coopRoom(code).size()).toBe(0);
    expect((await poll(host, code, "host")).status).toBe(404);
    expect(await listed()).not.toContain(code);

    // Deleting an unknown room is idempotent and allocates no storage.
    expect((await del(host, "never-existed-del")).status).toBe(204);
    expect(await world.coopRoom("never-existed-del").size()).toBe(0);
  });

  test("superseded and answered offers are not replayed on guest reconnect over WebSocket or HTTP", async () => {
    const [host, guest, code] = [randomUUID(), randomUUID(), fresh()];
    await create(host, code);
    await post(host, code, "host", "offer", { sdp: "old-offer", attempt: "a1" });
    await post(host, code, "host", "offer", { sdp: "new-offer", attempt: "a2" });
    await post(host, code, "host", "ice", { candidate: { candidate: "c-a2" }, attempt: "a2" });

    const guestWs = await socket(guest, code, "guest", 0);
    expect(await guestWs.next()).toEqual({ t: "hello", role: "guest", next: 3 });
    expect(await guestWs.next()).toEqual({ t: "signal", seq: 2, from: "host", kind: "offer", payload: { sdp: "new-offer", attempt: "a2" } });
    expect(await guestWs.next()).toEqual({ t: "signal", seq: 3, from: "host", kind: "ice", payload: { candidate: { candidate: "c-a2" }, attempt: "a2" } });

    // Answering the stale attempt does not clear the pending offer; answering a2 does.
    guestWs.send({ t: "signal", id: "stale", kind: "answer", payload: { sdp: "ans1", attempt: "a1" } });
    expect(await guestWs.next()).toEqual({ t: "ack", id: "stale", seq: 4 });
    expect((await poll(guest, code, "guest", 0)).body.messages.filter((m: Json) => m.kind === "offer")).toHaveLength(1);

    guestWs.send({ t: "signal", id: "ok", kind: "answer", payload: { sdp: "ans2", attempt: "a2" } });
    expect(await guestWs.next()).toEqual({ t: "ack", id: "ok", seq: 5 });

    // Guest reconnects from since=0: no answered or superseded offer is replayed (only non-offer signals remain).
    const reconnected = await socket(guest, code, "guest", 0);
    expect(await reconnected.next()).toEqual({ t: "hello", role: "guest", next: 5 });
    expect(await reconnected.next()).toEqual({ t: "signal", seq: 3, from: "host", kind: "ice", payload: { candidate: { candidate: "c-a2" }, attempt: "a2" } });
    expect((await poll(guest, code, "guest", 0)).body.messages.filter((m: Json) => m.kind === "offer")).toEqual([]);
    await guestWs.closes(4409);

    // Host sends a fresh offer -> arrives immediately on the reconnected socket.
    await post(host, code, "host", "offer", { sdp: "fresh-offer", attempt: "a3" });
    expect(await reconnected.next()).toEqual({ t: "signal", seq: 6, from: "host", kind: "offer", payload: { sdp: "fresh-offer", attempt: "a3" } });
    reconnected.discard();
  });

  test("poll with ice=1 returns default STUN ice_servers without leaking credentials", async () => {
    const [host, code] = [randomUUID(), fresh()];
    await create(host, code);
    const withIce = await call(host, `/v1/coop/rooms/${code}/signal?for=host&since=0&ice=1`);
    expect(withIce.status).toBe(200);
    expect(withIce.body.ice_servers).toEqual([{ urls: ["stun:stun.cloudflare.com:3478"] }]);
    const withoutIce = await poll(host, code, "host", 0);
    expect(withoutIce.body.ice_servers).toBeUndefined();
  });
});
