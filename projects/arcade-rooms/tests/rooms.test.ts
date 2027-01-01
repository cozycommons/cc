import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { LIMITS } from "../src/protocol";
import { API, COMMONS, PLAY, framed, signature, sleep, start, ticket, type Json, type Socket } from "./runtime";
import { heldAfterDisconnect } from "./vectors.json";

/** Acks wait for their commit, so most tests commit at once. */
const QUICK = { ...LIMITS, commitMs: 5 };
let world: Awaited<ReturnType<typeof start>>;
beforeAll(async () => { world = await start(); await world.hub().setLimits(QUICK); }, 60_000);
afterAll(async () => { await world?.stop(); });

let open: Socket[] = [];
beforeEach(() => { Object.assign(world.api, { status: 200, attempts: 0, most: 0, hold: null }); world.api.taken.length = 0; });
afterEach(async () => {
  for (const socket of open) socket.discard();
  open = [];
  await world.hub().breakPuts(null);
  await world.hub().setPunctual(false);
  await world.hub().setLimits(QUICK);
});

type Player = { user: string; sid: string; guest?: boolean };
const player = (extra: Partial<Player> = {}): Player => ({ user: randomUUID(), sid: randomUUID(), ...extra });
const b64 = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64");

async function connect({ user, sid, guest = false }: Player, kind: "socket" | "stream" = "socket") {
  const socket = await world.open(`/v1/rooms/${kind}?ticket=${ticket({ sub: user, sid, guest })}`);
  open.push(socket);
  return socket;
}
async function hello(who: Player, kind: "socket" | "stream" = "socket") {
  const socket = await connect(who, kind);
  socket.send({ t: "hello", session: "the-movie's-own-capability" });
  expect((await socket.next()).t).toBe("hello");
  return socket;
}
async function create(socket: Socket, extra: object = {}) {
  socket.send({ t: "room.create", id: "new", ...extra });
  return socket.until("room.joined");
}
async function join(socket: Socket, { room, invite }: Json) {
  socket.send({ t: "room.join", room, invite });
  return socket.until("room.joined");
}
async function pair(one = player(), two = player(), kind: "socket" | "stream" = "socket") {
  const a = await hello(one, kind);
  const created = await create(a);
  const b = await hello(two, kind);
  const joined = await join(b, created);
  return { a, b, created, joined, one, two };
}
async function play(a: Socket, b: Socket) {
  a.send({ t: "room.ready" });
  b.send({ t: "room.ready" });
  const begun = await a.until("room.start", "room.message", "ack");
  expect(await b.until("room.start", "room.message", "ack")).toEqual(begun);
  return begun.match as number;
}
async function say(socket: Socket, seq: number, data: string) {
  socket.send({ t: "room.send", seq, data });
  expect((await socket.until("ack", "room.message")).seq).toBe(seq);
}
const end = (m: number, reason: string, extra: object = {}) => b64({ k: "end", m, reason, ...extra });
async function results(count: number) {
  for (let tries = 0; world.api.taken.length < count && tries < 100; tries += 1) await sleep(50);
  return world.api.taken.map(({ first_user, second_user, outcome }) => [first_user, second_user, outcome]);
}
const held = async (user: string) => {
  const target = `/v1/rooms/held?user_id=${user}`;
  const response = await world.send(target, { headers: { "X-Arcade-Rooms-Signature": signature("GET", target) } });
  expect(response.status).toBe(200);
  return (await response.json() as Json).room;
};

describe("who gets in", () => {
  const upgrade = (query: string, headers: Json = { Origin: PLAY }) => world.send(`/v1/rooms/stream${query}`, { headers: { Upgrade: "websocket", ...headers } });

  test("a socket needs an allowed origin and a room ticket", async () => {
    const good = `?ticket=${ticket()}`;
    for (const headers of [{}, { Origin: "https://evil.test" }, { Origin: "null" }, { Origin: `${PLAY}.evil.test` }, { Origin: "http://play.cozycommons.dev" }]) {
      expect((await upgrade(good, headers)).status).toBe(403);
    }
    for (const query of ["", "?ticket=", "?ticket=commons-bearer", `?ticket=${ticket({ kind: "coop" })}`, `?ticket=${ticket({ exp: 1 })}`, `?ticket=${ticket({}, "x".repeat(40))}`]) {
      expect((await upgrade(query)).status).toBe(401);
    }
    expect((await world.send(`/v1/rooms/stream${good}`, { headers: { Origin: PLAY } })).status).toBe(426);
    // The API serves the frame itself while it has no player origin.
    for (const Origin of [COMMONS, API]) (await world.open(`/v1/rooms/socket${good}`, { Origin })).close();
    (await world.open(`/v1/rooms/stream${good}`, { Origin: API })).close();
  });

  test("a client cannot name itself: only the ticket says who it is", async () => {
    const { b, two, created } = await pair();
    b.close();
    const thief = await world.open(`/v1/rooms/socket?ticket=${ticket()}`, { Origin: PLAY, "X-Rooms-Caller": JSON.stringify({ ...two, guest: false }) });
    open.push(thief);
    thief.send({ t: "hello", session: two.sid, sub: two.user, user: two.user });
    await thief.until("hello");
    thief.send({ t: "room.join", room: created.room, invite: created.invite });
    expect((await thief.until("error")).code).toBe("room_full");
  });

  test("hello must come first, and soon", async () => {
    for (const first of [{ t: "ping" }, { t: "hello" }, "not json"]) {
      const socket = await connect(player());
      socket.send(first);
      await socket.closes(4401);
    }
    await world.hub().setLimits({ helloMs: 200 });
    expect(await (await connect(player(), "stream")).next()).toEqual({ t: "close", code: 4408, reason: "idle" });
    const trickle = await connect(player(), "stream");
    for (const byte of framed({ t: "hello", session: "x" }).subarray(0, 4)) {
      trickle.bytes(Uint8Array.of(byte));
      await sleep(70);
    }
    await trickle.closes(4408);
  });

  test("a player has at most eight sockets", async () => {
    const who = player();
    for (let count = 0; count < 8; count += 1) await hello(who);
    const ninth = await connect(who);
    ninth.send({ t: "hello", session: "x" });
    await ninth.closes(4429);
  });
});

describe.each(["socket", "stream"] as const)("the relay over the %s", (kind) => {
  test("two players start together and exchange a reliable stream", async () => {
    const { a, b, created, joined } = await pair(player(), player(), kind);
    expect(created).toMatchObject({ id: "new", sent: 0 });
    expect(created.room).toMatch(/^[\w-]{12}$/);
    expect(created.invite).toMatch(/^[\w-]{24}$/);
    expect(joined.you).not.toBe(created.you);
    expect(await play(a, b)).toBe(1);
    expect((await a.until("room.state")).members.map(({ ready }: Json) => ready)).toEqual([false, false]);

    a.send({ t: "room.send", seq: 1, data: b64("bag") });
    expect(await b.until("room.message")).toEqual({ t: "room.message", from: created.you, seq: 1, data: b64("bag") });
    expect(await a.until("ack")).toEqual({ t: "ack", seq: 1 });
    await say(a, 1, b64("again"));
    a.send({ t: "room.send", seq: 3, data: b64("skipped") });
    expect(await a.until("error")).toMatchObject({ code: "seq_gap", expected: 2 });
    await say(a, 2, b64("lock"));
    expect((await b.until("room.message")).seq).toBe(2);

    b.send({ t: "room.send", snapshot: "board", data: b64("old") });
    b.send({ t: "room.send", snapshot: "board", data: b64("new") });
    expect(await a.until("room.message")).toEqual({ t: "room.message", from: joined.you, snapshot: "board", data: b64("old") });
    expect((await a.until("room.message")).data).toBe(b64("new"));
    await b.quiet();
  });

  test("a dropped player misses nothing, and is not sent what it had", async () => {
    const { a, b, created, joined, two } = await pair(player(), player(), kind);
    await say(a, 1, b64("one"));
    await b.until("room.message");
    b.send({ t: "ack", from: created.you, seq: 1 });
    await b.quiet();
    b.close();
    let state = await a.until("room.state");
    while (state.members[1]?.connected !== false) state = await a.until("room.state");
    await say(a, 2, b64("two"));
    a.send({ t: "room.send", snapshot: "board", data: b64("latest") });
    await a.quiet();

    // A reopened page is a new launch of the same player.
    const again = await hello({ ...two, sid: randomUUID() }, kind);
    expect((await join(again, created)).you).toBe(joined.you);
    expect(await again.until("room.message")).toMatchObject({ seq: 2, data: b64("two") });
    expect(await again.until("room.message")).toMatchObject({ snapshot: "board", data: b64("latest") });
    expect((await a.until("room.state")).members[1].connected).toBe(true);
  });

  test("frames that are too large, malformed or unknown close the socket", async () => {
    for (const [message, code] of [[{ t: "ping", pad: "x".repeat(8200) }, 4413], ["not json", 4400], ['{"no":"type"}', 4400], [{ t: "room.nuke" }, 4400]] as const) {
      const socket = await hello(player(), kind);
      socket.send(message);
      await socket.closes(code);
    }
    const flood = await hello(player(), kind);
    for (let count = 0; count < 200; count += 1) flood.send({ t: "ping" });
    await flood.closes(4429);
  });
});

describe("the byte stream", () => {
  test("frames split and coalesce freely, and share rooms with text sockets", async () => {
    const socket = await connect(player(), "stream");
    const first = framed({ t: "hello", session: "x" });
    for (const piece of [first.subarray(0, 2), first.subarray(2, 7), first.subarray(7)]) socket.bytes(piece);
    expect((await socket.next()).t).toBe("hello");
    socket.bytes(Buffer.concat([framed({ t: "ping" }), framed({ t: "ping" }), framed({ t: "ping" }).subarray(0, 3)]));
    expect([(await socket.next()).t, (await socket.next()).t]).toEqual(["pong", "pong"]);
    socket.bytes(framed({ t: "ping" }).subarray(3));
    expect((await socket.next()).t).toBe("pong");

    const text = await hello(player());
    const created = await create(text);
    await join(socket, created);
    await play(text, socket);
  });

  test("a bad length, bad text or a text message closes it", async () => {
    const size = (length: number) => { const head = Buffer.alloc(4); head.writeUInt32BE(length); return head; };
    for (const [bytes, code] of [[size(9000), 4413], [size(0), 4400], [Buffer.concat([size(3), Buffer.from([0xff, 0xfe, 0xfd])]), 4400]] as const) {
      const socket = await hello(player(), "stream");
      socket.bytes(bytes);
      await socket.closes(code);
    }
    const socket = await hello(player(), "stream");
    socket.raw.send('{"t":"ping"}');
    await socket.closes(4400);
    const text = await hello(player());
    text.bytes(framed({ t: "ping" }));
    await text.closes(4400);
  });

  test("fragments that complete no frame cost tokens too", async () => {
    await world.hub().setLimits({ burst: 20, ratePerS: 0.001 });
    const socket = await hello(player(), "stream");
    const piece = framed({ t: "ping", pad: "x".repeat(30) });
    for (const byte of piece.subarray(0, -1)) socket.bytes(Uint8Array.of(byte));
    await socket.closes(4429);
  });
});

describe("rooms", () => {
  test("they are isolated, and one error hides whether a room exists", async () => {
    const first = await pair();
    const second = await pair();
    await say(first.a, 1, b64("for b only"));
    await first.b.until("room.message");
    await second.a.quiet();
    second.a.send({ t: "room.join", room: first.created.room, invite: first.created.invite });
    expect((await second.a.until("error")).code).toBe("already_in_room");
    const outsider = await hello(player());
    for (const [message, code] of [
      [{ t: "room.send", seq: 1, data: b64("x") }, "not_member"], [{ t: "room.state" }, "not_member"],
      [{ t: "room.join", room: first.created.room, invite: second.created.invite }, "not_found"], [{ t: "room.join", room: "nope", invite: "x" }, "not_found"],
      [{ t: "room.join", room: first.created.room, invite: first.created.invite }, "room_full"],
      [{ t: "room.create", capacity: 5 }, "bad_request"], [{ t: "room.create", capacity: true }, "bad_request"],
    ] as const) {
      outsider.send({ id: "op", ...message });
      expect(await outsider.until("error")).toEqual({ t: "error", id: "op", code });
    }
  });

  test("payloads, snapshots and rooms for each player are limited", async () => {
    const who = player();
    const socket = await hello(who);
    await create(socket);
    for (const [message, code] of [
      [{ seq: 1, data: "not base64!" }, "bad_request"], [{ seq: 1 }, "bad_request"], [{ seq: 0, data: "" }, "bad_request"], [{ seq: true, data: "" }, "bad_request"],
      [{ seq: 1, data: b64("x".repeat(4097)) }, "payload_too_large"], [{ snapshot: "", data: "" }, "bad_request"], [{ snapshot: "k".repeat(33), data: "" }, "bad_request"],
    ] as const) {
      socket.send({ t: "room.send", ...message });
      expect((await socket.until("error")).code).toBe(code);
    }
    for (let key = 0; key < 9; key += 1) socket.send({ t: "room.send", snapshot: `k${key}`, data: "" });
    expect((await socket.until("error")).code).toBe("too_many_snapshots");
    for (let count = 0; count < 3; count += 1) await create(await hello(who));
    const fifth = await hello(who);
    fifth.send({ t: "room.create" });
    expect((await fifth.until("error")).code).toBe("too_many_rooms");
  });

  test("a newer socket for a seat closes the older one", async () => {
    const { b, created, joined, two } = await pair();
    const again = await hello({ ...two, sid: randomUUID() });
    expect((await join(again, created)).you).toBe(joined.you);
    await b.closes(4409);
  });

  test("leaving empties the room, and storage with it", async () => {
    const { a, b, created } = await pair();
    b.send({ t: "room.leave", id: "bye" });
    expect(await b.until("room.left")).toEqual({ t: "room.left", id: "bye", room: created.room });
    a.send({ t: "room.leave" });
    await a.until("room.left");
    expect((await world.hub().keys()).filter((key) => key.includes(created.room))).toEqual([]);
    a.send({ t: "room.join", room: created.room, invite: created.invite });
    expect((await a.until("error")).code).toBe("not_found");
  });

  test("a seat is held for the grace period only, and only the API may ask", async () => {
    await world.hub().setLimits({ graceMs: 600 });
    const { a, b, created, one, two } = await pair();
    expect(await held(two.user)).toBeNull();
    b.close();
    let state = await a.until("room.state");
    while (state.members[1]?.connected !== false) state = await a.until("room.state");
    for (const step of heldAfterDisconnect) {
      const user = step.user === "guest" ? two.user : one.user;
      expect(await held(user)).toBe(step.held ? `${created.room}.${created.invite}` : null);
    }

    const target = `/v1/rooms/held?user_id=${two.user}`;
    const other = signature("GET", `/v1/rooms/held?user_id=${one.user}`);
    for (const header of [undefined, "", other, signature("POST", target), signature("GET", target, "", { at: 1 }), signature("GET", target, "", { secret: "y".repeat(40) })]) {
      expect((await world.send(target, { headers: { Origin: COMMONS, ...(header === undefined ? {} : { "X-Arcade-Rooms-Signature": header }) } })).status).toBe(401);
    }
    const nobody = "/v1/rooms/held?user_id=me";
    expect((await world.send(nobody, { headers: { "X-Arcade-Rooms-Signature": signature("GET", nobody) } })).status).toBe(422);

    state = await a.until("room.state");
    expect(state.members).toHaveLength(1);
    expect(await held(two.user)).toBeNull();
  });

  test("a silent socket closes, and one that pings stays", async () => {
    const quiet = await hello(player());
    const alive = await hello(player());
    await world.hub().setLimits({ idleMs: 700 });
    const later = await hello(player());
    const timer = setInterval(() => alive.send({ t: "ping" }), 200);
    await later.closes(4408);
    clearInterval(timer);
    expect(alive.closed).toBeNull();
    void quiet;
  });

  test("a reader that falls behind loses its socket, then its seat", async () => {
    await world.hub().setLimits({ outbox: 8, pendingMessages: 20 });
    const { a, b, created, two } = await pair();
    for (let seq = 1; seq <= 9; seq += 1) await say(a, seq, b64("x"));
    await b.closes(4503);
    // What a join replays is on top of what a live socket may be behind by.
    const again = await hello(two);
    await join(again, created);
    for (let seq = 1; seq <= 9; seq += 1) expect((await again.until("room.message")).seq).toBe(seq);
    await again.quiet();
    again.close();
    for (let seq = 10; seq <= 21; seq += 1) await say(a, seq, b64("x"));
    a.send({ t: "room.state", id: "who" });
    expect((await a.reply("who")).members).toHaveLength(1);
  });

  test("what one member may hold back is bounded in bytes too", async () => {
    await world.hub().setLimits({ pendingBytes: 100 });
    const { a, b } = await pair();
    await say(a, 1, b64("x".repeat(60)));
    await say(a, 2, b64("x".repeat(60)));
    await b.closes(4503);
  });
});

describe("matches", () => {
  test("each decided match reaches the Commons API once", async () => {
    const { a, b, one, two } = await pair();
    let match = await play(a, b);
    await say(a, 1, end(match, "topout", { t: 5000 }));
    await say(b, 1, b64("\u0001not json"));
    await say(b, 2, end(match, "won", { t: 5100 }));
    await say(b, 3, end(match, "topout", { t: 6000 }));
    expect(await results(1)).toEqual([[one.user, two.user, "lose"]]);
    expect(world.api.taken[0]).toMatchObject({ v: 1, match_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });

    match = await play(a, b);
    await say(a, 2, end(match - 1, "topout", { t: 1 }));
    await say(a, 3, end(match, "time", { kod: 0, sent: 6, height: 9 }));
    await say(b, 4, end(match, "time", { kod: 0, sent: 4, height: 3 }));
    expect((await results(2))[1]).toEqual([one.user, two.user, "win"]);
    expect(new Set(world.api.taken.map(({ match_id }) => match_id)).size).toBe(2);
    await sleep(200);
    expect((await world.hub().keys()).filter((key) => key.startsWith("result:"))).toEqual([]);
  });

  test("leaving, or not coming back, forfeits", async () => {
    await world.hub().setLimits({ graceMs: 300 });
    const first = await pair();
    await play(first.a, first.b);
    first.b.send({ t: "room.leave" });
    expect(await results(1)).toEqual([[first.one.user, first.two.user, "win"]]);
    const second = await pair();
    await play(second.a, second.b);
    second.b.close();
    expect((await results(2))[1]).toEqual([second.one.user, second.two.user, "win"]);
  });

  test("an alarm that rings on the dot does not stop the ones after it", async () => {
    await world.hub().setLimits({ graceMs: 300 });
    await world.hub().setPunctual(true);
    // The alarm that ends the held seat decides the match, so it asks for an alarm at the time that is ringing.
    const first = await pair();
    await play(first.a, first.b);
    first.b.close();
    expect(await results(1)).toEqual([[first.one.user, first.two.user, "win"]]);
    const second = await pair();
    await play(second.a, second.b);
    second.b.send({ t: "room.leave" });
    expect((await results(2))[1]).toEqual([second.one.user, second.two.user, "win"]);
  }, 10_000);

  test("a match that both players leave behind has no winner", async () => {
    await world.hub().setLimits({ graceMs: 300 });
    const { a, b, created, one } = await pair();
    await play(a, b);
    // Both seats are held from the same moment on, as after a deploy.
    await world.hub().crash();
    expect(await held(one.user)).toBe(`${created.room}.${created.invite}`);
    await sleep(600);
    expect(await held(one.user)).toBeNull();
    const second = await pair();
    await play(second.a, second.b);
    second.b.close();
    expect(await results(1)).toEqual([[second.one.user, second.two.user, "win"]]);
  });

  test("a page that comes back and marks itself ready has quit the match", async () => {
    const { a, b, one, two, created } = await pair();
    const match = await play(a, b);
    b.close();
    const again = await hello({ ...two, sid: randomUUID() });
    await join(again, created);
    again.send({ t: "room.ready" });
    await say(a, 1, end(match, "won"));
    expect(await results(1)).toEqual([[one.user, two.user, "win"]]);
  });

  test("a guest, or a player against themselves, is never recorded", async () => {
    const same = randomUUID();
    for (const [one, two] of [[player(), player({ guest: true })], [player(), player({ user: "g.someone" })], [player({ user: same }), player({ user: same })]]) {
      // The same player takes a second seat only while the room has space and the first is connected.
      const { a, b } = await pair(one, two);
      const match = await play(a, b);
      await say(a, 1, end(match, "topout"));
      await say(b, 1, end(match, "won"));
    }
    await sleep(500);
    expect(world.api.attempts).toBe(0);
  });

  test("a result waits out an API that is away, and stops at one that refuses it", async () => {
    world.api.status = 503;
    const { a, b, one, two } = await pair();
    let match = await play(a, b);
    await say(a, 1, end(match, "topout"));
    await say(b, 1, end(match, "won"));
    for (let tries = 0; !world.api.attempts && tries < 60; tries += 1) await sleep(50);
    expect(world.api.attempts).toBe(1);
    // The object may start again before the API is back.
    await world.hibernate();
    world.api.status = 200;
    expect(await results(1)).toEqual([[one.user, two.user, "lose"]]);

    world.api.status = 422;
    match = await play(a, b);
    await say(a, 2, end(match, "topout"));
    await say(b, 2, end(match, "won"));
    for (let tries = 0; world.api.attempts < 3 && tries < 60; tries += 1) await sleep(50);
    await sleep(200);
    expect((await world.hub().keys()).filter((key) => key.startsWith("result:"))).toEqual([]);
  }, 20_000);
});

describe("results on their way", () => {
  /** Matches that end at once, because one player leaves. */
  async function decide(count: number) {
    for (let made = 0; made < count; made += 1) {
      const { a, b } = await pair();
      await play(a, b);
      b.send({ t: "room.leave" });
      await b.until("room.left", "room.message");
      a.send({ t: "room.leave" });
      await a.until("room.left", "room.message");
    }
  }
  const attempts = async (count: number) => { for (let tries = 0; world.api.attempts < count && tries < 120; tries += 1) await sleep(50); };

  test("at most five at a time, and the next goes as soon as one is taken", async () => {
    let release = () => {};
    world.api.hold = new Promise<void>((resolve) => { release = resolve; });
    await decide(7);
    await attempts(5);
    await sleep(300);
    expect([world.api.attempts, world.api.most]).toEqual([5, 5]);
    world.api.hold = null;
    release();
    expect(await results(7)).toHaveLength(7);
    expect([world.api.attempts, world.api.most]).toEqual([7, 5]);
  });

  test("a hub that starts again in the middle of a delivery sends the result again by itself", async () => {
    let release = () => {};
    world.api.hold = new Promise<void>((resolve) => { release = resolve; });
    await world.hub().setDelivery({ timeoutMs: 500, firstRetryMs: 200 });
    await decide(1);
    await attempts(1);
    await world.hub().crash();
    world.api.hold = null;
    // Nothing else wakes the hub: only the alarm that was set while the result was on its way.
    await attempts(2);
    release();
    expect(world.api.attempts).toBe(2);
    for (let tries = 0; world.api.taken.length < 2 && tries < 40; tries += 1) await sleep(50);
    expect(new Set(world.api.taken.map(({ match_id }) => match_id)).size).toBe(1);
  }, 15_000);
});

describe("what storage has", () => {
  const rows = async (room: string, kind: string) => (await world.hub().keys()).filter((key) => key.startsWith(`${kind}:${room}:`));

  test("each commit writes only the new messages, and what everybody has is deleted", async () => {
    await world.hub().setLimits({ lazyCommitMs: 100 });
    const { a, b, created, joined, one, two } = await pair();
    for (let seq = 1; seq <= 5; seq += 1) await say(a, seq, b64(`m${seq}`));
    expect(await rows(created.room, "chunk")).toHaveLength(5);
    await world.hub().writes();
    await say(a, 6, b64("m6"));
    // One small row for one message, however much waits before it.
    expect(await world.hub().writes()).toEqual([`chunk:${created.room}:${created.you}:000000000006`]);

    b.send({ t: "ack", from: created.you, seq: 4 });
    await sleep(300);
    expect((await rows(created.room, "chunk")).map((key) => Number(key.split(":")[3]))).toEqual([5, 6]);
    a.send({ t: "room.send", snapshot: "board", data: b64("latest") });
    await sleep(300);
    await world.hub().crash();
    const back = await hello(two);
    expect((await join(back, created)).you).toBe(joined.you);
    expect([await back.until("room.message"), await back.until("room.message"), await back.until("room.message")]).toMatchObject([
      { seq: 5, data: b64("m5") }, { seq: 6, data: b64("m6") }, { snapshot: "board", data: b64("latest") }]);

    back.send({ t: "ack", from: created.you, seq: 6 });
    await sleep(300);
    expect(await rows(created.room, "chunk")).toEqual([]);
    // With no message left, the stream still knows how far it came.
    await world.hub().crash();
    const again = await hello(one);
    expect((await join(again, created)).sent).toBe(6);
    await say(again, 7, b64("m7"));
  });

  test("a sender that left is remembered until everybody has its messages, and through a crash", async () => {
    await world.hub().setLimits({ lazyCommitMs: 100 });
    const { a, b, created, two } = await pair();
    await say(a, 1, b64("last words"));
    a.send({ t: "room.leave" });
    await a.until("room.left");
    b.close();
    await world.hub().crash();
    const back = await hello(two);
    await join(back, created);
    expect(await back.until("room.message")).toMatchObject({ from: created.you, seq: 1, data: b64("last words") });
    back.send({ t: "ack", from: created.you, seq: 1 });
    await sleep(300);
    expect((await world.hub().keys()).filter((key) => key.includes(created.you))).toEqual([]);
  });

  test("a message that cannot be saved is not acknowledged until it is", async () => {
    const { a, b, created, one } = await pair();
    const other = await pair();
    await say(a, 1, b64("saved"));
    await b.until("room.message");
    await world.hub().breakPuts(`chunk:${created.room}`);
    a.send({ t: "room.send", seq: 2, data: b64("not yet") });
    a.send({ t: "room.send", seq: 3, data: b64("nor this") });
    // The relay goes on, and so does every other room.
    expect([(await b.until("room.message")).seq, (await b.until("room.message")).seq]).toEqual([2, 3]);
    await say(other.a, 1, b64("fine"));
    await sleep(400);
    await a.quiet();
    expect(await rows(created.room, "chunk")).toHaveLength(1);

    // It tries again by itself.
    await world.hub().breakPuts(null);
    expect([(await a.until("ack")).seq, (await a.until("ack")).seq]).toEqual([2, 3]);
    await world.hub().crash();
    const back = await hello(one);
    expect((await join(back, created)).sent).toBe(3);
  });

  test("a hub that cannot save starts all the same, and promises no seat", async () => {
    const { a, created, one, two } = await pair();
    await say(a, 1, b64("saved"));
    await world.hub().breakPuts("room:");
    await world.hub().crash();
    // Every seat is now held, which the hub cannot save.
    expect(await held(two.user)).toBe(`${created.room}.${created.invite}`);
    const early = await hello(one);
    early.send({ t: "room.join", room: created.room, invite: created.invite });
    await early.closes(1011);
    await world.hub().breakPuts(null);
    const back = await hello(one);
    expect((await join(back, created)).sent).toBe(1);
  });

  test("a result that cannot be saved is not sent until it is", async () => {
    await world.hub().setDelivery({ firstRetryMs: 100 });
    await world.hub().breakPuts("result:");
    const { a, b, one, two } = await pair();
    const match = await play(a, b);
    await say(a, 1, end(match, "topout"));
    await say(b, 1, end(match, "won"));
    await sleep(500);
    expect(world.api.attempts).toBe(0);
    await world.hub().breakPuts(null);
    expect(await results(1)).toEqual([[one.user, two.user, "lose"]]);
  });
});

describe("starting again", () => {
  test("hibernation keeps the seats, the match, the stream and half a frame", async () => {
    const { a, b, one, two, created } = await pair(player(), player(), "stream");
    const match = await play(a, b);
    await say(a, 1, b64("before"));
    await b.until("room.message");
    const ping = framed({ t: "ping" });
    b.bytes(ping.subarray(0, 6));
    const born = await world.hub().instance();
    await world.hibernate();
    b.bytes(ping.subarray(6));
    await b.until("pong");
    expect(await world.hub().instance()).not.toBe(born);

    await say(a, 2, end(match, "topout"));
    expect((await b.until("room.message")).seq).toBe(2);
    await say(b, 1, end(match, "won"));
    expect(await results(1)).toEqual([[one.user, two.user, "lose"]]);
    b.close();
    const again = await hello(two, "stream");
    expect(await join(again, created)).toMatchObject({ sent: 1 });
    expect([(await again.until("room.message")).seq, (await again.until("room.message")).seq]).toEqual([1, 2]);
  });

  test("a crash or a new version drops the sockets, not the rooms, and loses nothing that was acknowledged", async () => {
    const { a, b, one, two, created, joined } = await pair();
    await play(a, b);
    // With the real grouping, so that an ack that ran ahead of its commit would show here.
    await world.hub().setLimits(LIMITS);
    for (let seq = 1; seq <= 30; seq += 1) a.send({ t: "room.send", seq, data: b64(`m${seq}`) });
    let acked = 0;
    while (acked < 30) acked = (await a.until("ack")).seq;
    await world.hub().crash();
    expect(await held(two.user)).toBe(`${created.room}.${created.invite}`);
    const back = await hello(one);
    expect((await join(back, created)).sent).toBe(30);
    const other = await hello(two);
    expect((await join(other, created)).you).toBe(joined.you);
    for (let seq = 1; seq <= 30; seq += 1) expect(await other.until("room.message")).toMatchObject({ seq, data: b64(`m${seq}`) });
  });
});
