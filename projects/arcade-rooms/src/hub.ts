import { DurableObject } from "cloudflare:workers";
import { SIGNATURE_HEADER, sameSecret, signRequest, usable } from "./auth";
import { CALLER, type Env } from "./env";
import {
  LIMITS, byteLength, decodeJson, declaredSize, frame, hasFrame, isRecord, joinBytes, judge, parse, payloadSize, readEnd, takeFrame, token,
  type End, type Kind, type Limits, type Message, type Outcome,
} from "./protocol";
import { Room, Stream, type Entry, type Member } from "./room";

const SECOND = 1000;
const HOUR = 3600 * SECOND;
const DELIVERY = { timeoutMs: 8 * SECOND, firstRetryMs: 2 * SECOND, mostRetryMs: 5 * 60 * SECOND, atOnce: 5, keepMs: 72 * HOUR };
const SAVE_RETRY = { firstMs: 250, mostMs: 30 * SECOND };
/** The API read these results and will never take them, so sending them again cannot help. */
const NEVER = new Set([400, 413, 422]);
const QUIT = readEnd({ reason: "quit" });
const WON = readEnd({ reason: "won" });
const BUFFERED_BYTES = 2 * 1024 * 1024;

export interface Caller { user: string; sid: string; guest: boolean }

/** What a socket keeps through hibernation, in its attachment (at most 16 KiB). */
interface Saved extends Caller {
  kind: Kind;
  greeted: boolean;
  closed: boolean;
  /** When its last whole frame came, or when it opened. */
  seen: number;
  room: string | null;
  member: string | null;
  replayed: number;
  /** The start of a stream frame whose end has not come yet. */
  partial: Uint8Array | null;
}

interface Conn extends Omit<Saved, "room" | "member"> {
  ws: WebSocket;
  room: Room | null;
  member: Member | null;
  tokens: number;
  refilled: number;
}

export interface MatchResult { id: string; first: string; second: string; outcome: Outcome; at: number; attempts: number; nextAt: number }

class RoomError extends Error {
  constructor(readonly code: string, readonly detail: Record<string, unknown> = {}) { super(code); }
}

type When = "now" | "soon" | "lazy";

/** What storage has of a stream: its `stream:` row, and the `chunk:` rows by their last message. */
interface Stored { sent: number; chunks: number[]; /** The last message in either. */ seq: number }

const roomKey = (room: string) => `room:${room}`;
const streamKey = (room: string, member: string) => `stream:${room}:${member}`;
const snapshotsKey = (room: string, member: string) => `snapshots:${room}:${member}`;
/** Padded, so that a list comes in order. */
const chunkKey = (room: string, member: string, last: number) => `chunk:${room}:${member}:${String(last).padStart(12, "0")}`;
const resultKey = (id: string) => `result:${id}`;

/**
 * Every live room, in one object, because the limits and the held seat of a player reach across rooms.
 *
 * Memory is what counts. Storage follows it in commits, and a pending commit is a timer, which also keeps the object
 * from hibernating, so an object that hibernates has always saved everything.
 */
export class ArcadeRoomHubDO extends DurableObject<Env> {
  protected limits: Limits = LIMITS;
  protected delivery = DELIVERY;
  private readonly rooms = new Map<string, Room>();
  private readonly conns = new Map<WebSocket, Conn>();
  private readonly seats = new Map<Member, Conn>();
  private readonly results = new Map<string, MatchResult>();
  /** The results on their way to the API, and when each is sure to have ended. */
  private readonly sending = new Map<string, number>();
  private readonly stored = new Map<string, Stored>();
  /** What storage does not have yet, by key. `at` is 0 for all that the next commit must take, and later for the rest. */
  private readonly dirty = new Map<string, { save: () => void; at: number }>();
  private owedAcks: { conn: Conn; seq: number; room: string; member: string }[] = [];
  /** How many commits in a row could not save everything. */
  private failures = 0;
  private commitAt = Infinity;
  private committedAt = 0;
  private timer: { at: number; id: ReturnType<typeof setTimeout> } | null = null;
  private alarmAt: number | null = null;
  /** When the last alarm rang, or was due if that is later. */
  private rangAt = 0;
  /** An alarm set before the event that woke the object has run could take the place of the one that is ringing. */
  private waking = true;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.alarmAt = await ctx.storage.getAlarm();
      this.restore();
      this.commit();
    });
  }

  protected get kv() { return this.ctx.storage.kv; }

  // Sockets

  async fetch(request: Request): Promise<Response> {
    const { user, sid, guest }: Caller = JSON.parse(request.headers.get(CALLER) ?? "null");
    const kind: Kind = new URL(request.url).pathname === "/stream" ? "stream" : "text";
    const { 0: client, 1: ws } = new WebSocketPair();
    const now = Date.now();
    this.ctx.acceptWebSocket(ws);
    const conn: Conn = {
      ws, kind, user, sid, guest, greeted: false, closed: false, seen: now, room: null, member: null, replayed: 0, partial: null,
      tokens: this.limits.burst, refilled: now,
    };
    this.conns.set(ws, conn);
    this.save(conn);
    this.arm(now + this.limits.helloMs);
    this.settle();
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): void {
    const conn = this.conns.get(ws);
    if (!conn) return;
    try {
      if (conn.kind === "stream") this.readStream(conn, data);
      else if (typeof data === "string") this.readFrame(conn, data);
      else this.close(conn, 4400, "text frames only");
    } catch (error) {
      console.error("Arcade room message failed", error instanceof Error ? error.name : "unknown");
      this.close(conn, 1011, "server error");
    }
    if (!conn.closed) this.save(conn);
    this.settle();
  }

  webSocketClose(ws: WebSocket): void { this.gone(ws); }

  webSocketError(ws: WebSocket): void { this.gone(ws); }

  private gone(ws: WebSocket) {
    const conn = this.conns.get(ws);
    if (!conn) return;
    conn.closed = true;
    this.conns.delete(ws);
    this.detach(conn);
    this.settle();
  }

  private save({ ws, room, member, kind, user, sid, guest, greeted, closed, seen, replayed, partial }: Conn) {
    const saved: Saved = { kind, user, sid, guest, greeted, closed, seen, replayed, partial, room: room?.id ?? null, member: member?.id ?? null };
    ws.serializeAttachment(saved);
  }

  private restore() {
    for (const [, row] of this.kv.list<ReturnType<Room["toRow"]>>({ prefix: "room:" })) this.rooms.set(row.id, Room.fromRow(row));
    this.restoreStreams();
    for (const [, result] of this.kv.list<MatchResult>({ prefix: "result:" })) this.results.set(result.id, result);

    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const saved: Saved | null = ws.deserializeAttachment();
      if (!saved || saved.closed) continue;
      const room = this.rooms.get(saved.room ?? "") ?? null;
      const member = room?.members.get(saved.member ?? "") ?? null;
      const conn: Conn = { ...saved, ws, room: member && room, member, tokens: this.limits.burst, refilled: now };
      this.conns.set(ws, conn);
      if (member) this.seats.set(member, conn);
    }
    // After a crash or a new version no socket is left, so every seat is held as if its player had just dropped.
    for (const room of this.rooms.values()) {
      const lost = Array.from(room.members.values()).filter((member) => member.expiresAt === null && !this.seats.has(member));
      for (const member of lost) this.hold(room, member);
      if (lost.length) this.broadcast(room);
    }
  }

  private restoreStreams() {
    const { kv } = this;
    const found = new Map<string, { room: string; member: string; stream: Stream }>();
    const open = (key: string) => {
      const [, room, member] = key.split(":");
      const name = streamKey(room, member);
      let each = found.get(name);
      if (!each) {
        // A row whose room is gone was left by a delete that failed. It gets a stream of its own and is deleted below.
        found.set(name, each = { room, member, stream: this.rooms.get(room)?.stream(member) ?? new Stream() });
        this.stored.set(name, { sent: 0, chunks: [], seq: 0 });
      }
      return { ...each, stored: this.stored.get(name)! };
    };
    for (const [key, { sent, total }] of kv.list<Pick<Stream, "sent" | "total">>({ prefix: "stream:" })) {
      const { stream, stored } = open(key);
      Object.assign(stream, { sent, total });
      stored.sent = stored.seq = sent;
    }
    for (const [key, entries] of kv.list<Entry[]>({ prefix: "chunk:" })) {
      const { stream, stored } = open(key);
      stored.chunks.push(entries[entries.length - 1].seq);
      stored.seq = Math.max(stored.seq, entries[entries.length - 1].seq);
      stream.restore(entries);
    }
    for (const [key, snapshots] of kv.list<Stream["snapshots"]>({ prefix: "snapshots:" })) open(key).stream.snapshots = snapshots;
    for (const room of this.rooms.values()) room.settleStreams();
    for (const [name, { room, member, stream }] of found) {
      if (this.rooms.get(room)?.streams.get(member) !== stream) {
        this.touchStream(room, member);
        this.touchSnapshots(room, member, "now");
      } else if (this.stored.get(name)!.chunks[0] < (stream.log[0]?.seq ?? Infinity)) this.touchStream(room, member, "lazy");
    }
  }

  private send(conn: Conn, message: Record<string, unknown>) {
    if (conn.closed) return;
    // A slow reader loses its socket, not its messages: they stay pending for its return.
    if (conn.ws.bufferedAmount > BUFFERED_BYTES) this.close(conn, 4503, "slow consumer");
    else this.write(conn, message);
  }

  private write({ ws, kind }: Conn, message: Record<string, unknown>) {
    const text = JSON.stringify(message);
    try {
      ws.send(kind === "stream" ? frame(text) : text);
    } catch {
      // The socket is already gone. Its close event follows.
    }
  }

  private close(conn: Conn, code: number, reason: string) {
    if (conn.closed) return;
    // A movie sees that its socket closed but never the code, so the last frame says why.
    if (conn.kind === "stream") this.write(conn, { t: "close", code, reason });
    conn.closed = true;
    this.conns.delete(conn.ws);
    try {
      conn.partial = null;
      this.save(conn);
      conn.ws.close(code, reason);
    } catch {
      // It closed first.
    }
    this.detach(conn);
  }

  private takeToken(conn: Conn) {
    const now = Date.now();
    conn.tokens = Math.min(this.limits.burst, conn.tokens + (now - conn.refilled) / SECOND * this.limits.ratePerS);
    conn.refilled = now;
    if (conn.tokens < 1) return false;
    conn.tokens -= 1;
    return true;
  }

  private readStream(conn: Conn, data: string | ArrayBuffer) {
    if (typeof data === "string") return this.close(conn, 4400, "binary frames only");
    let buffer = joinBytes(conn.partial, new Uint8Array(data));
    // A message that completes no frame still costs a token, so fragments cannot flood.
    if (!hasFrame(buffer) && !this.takeToken(conn)) return this.close(conn, 4429, "rate limit");
    while (!conn.closed) {
      const size = declaredSize(buffer);
      if (size === null) break;
      if (size === 0) return this.close(conn, 4400, "empty frame");
      if (size > this.limits.frameBytes) return this.close(conn, 4413, "frame too large");
      if (!hasFrame(buffer)) break;
      const { text, rest } = takeFrame(buffer, size);
      if (text === null) return this.close(conn, 4400, "invalid envelope");
      buffer = rest;
      this.readFrame(conn, text);
    }
    conn.partial = buffer.length ? buffer.slice() : null;
  }

  private readFrame(conn: Conn, text: string) {
    const { frameBytes } = this.limits;
    if (text.length > frameBytes || (text.length * 3 > frameBytes && byteLength(text) > frameBytes)) return this.close(conn, 4413, "frame too large");
    if (!this.takeToken(conn)) return this.close(conn, 4429, "rate limit");
    conn.seen = Date.now();
    const message = parse(text);
    if (!conn.greeted) return this.greet(conn, message);
    if (!message) return this.close(conn, 4400, "invalid envelope");
    this.handle(conn, message);
  }

  /** The ticket already said who this is. The movie's own `session` is a capability only the Commons API can read. */
  private greet(conn: Conn, message: Message | null) {
    if (message?.t !== "hello" || typeof message.session !== "string") return this.close(conn, 4401, "launch session required");
    const { limits } = this;
    const open = Array.from(this.conns.values()).filter((other) => other.greeted && other.user === conn.user).length;
    if (open >= limits.socketsPerUser) return this.close(conn, 4429, "too many sockets");
    conn.greeted = true;
    this.arm(conn.seen + limits.idleMs);
    this.send(conn, { t: "hello", limits: {
      payload_bytes: limits.payloadBytes, rate_per_s: limits.ratePerS, burst: limits.burst,
      idle_s: limits.idleMs / SECOND, grace_s: limits.graceMs / SECOND, capacity_max: limits.capacityMax,
    } });
  }

  private detach(conn: Conn) {
    const { room, member } = conn;
    conn.room = conn.member = null;
    if (!room || !member || this.seats.get(member) !== conn) return;
    this.hold(room, member);
    this.broadcast(room);
  }

  /** Keeps the seat of a player whose socket is gone, for the grace period. */
  private hold(room: Room, member: Member) {
    this.seats.delete(member);
    member.ready = false;
    member.expiresAt = Date.now() + this.limits.graceMs;
    this.arm(member.expiresAt);
    this.touch(room);
  }

  /** The seat this player dropped last and can still take back, as a join code. */
  held(user: string): string | null {
    this.settle();
    let best: { at: number; code: string } | null = null;
    for (const room of this.rooms.values()) {
      for (const { user: owner, expiresAt } of room.members.values()) {
        if (owner === user && expiresAt !== null && expiresAt > Date.now() && expiresAt > (best?.at ?? 0)) {
          best = { at: expiresAt, code: `${room.id}.${room.invite}` };
        }
      }
    }
    return best?.code ?? null;
  }

  // Requests

  private handle(conn: Conn, message: Message) {
    const id = typeof message.id === "string" && message.id.length <= 64 ? message.id : null;
    try {
      switch (message.t) {
        case "ping": return this.send(conn, { t: "pong" });
        case "room.create": return this.create(conn, message, id);
        case "room.join": return this.join(conn, message, id);
        case "room.ready": return this.ready(conn, message);
        case "room.leave": return this.leave(conn, id);
        case "room.state": {
          const { room, member } = this.seatOf(conn);
          return this.send(conn, { ...this.stateFor(room, member), id });
        }
        case "room.send": return this.relay(conn, message);
        case "ack": return this.acknowledge(conn, message);
        default: return this.close(conn, 4400, "unknown message type");
      }
    } catch (error) {
      if (!(error instanceof RoomError)) throw error;
      this.send(conn, { t: "error", id, code: error.code, ...error.detail });
    }
  }

  private seatOf({ room, member }: Conn) {
    if (!room || !member) throw new RoomError("not_member");
    return { room, member };
  }

  private checkUserRooms(user: string) {
    let count = 0;
    for (const room of this.rooms.values()) for (const member of room.members.values()) if (member.user === user) count += 1;
    if (count >= this.limits.roomsPerUser) throw new RoomError("too_many_rooms");
  }

  private create(conn: Conn, { capacity = 2 }: Message, id: string | null) {
    if (conn.member) throw new RoomError("already_in_room");
    if (typeof capacity !== "number" || !Number.isInteger(capacity) || capacity < 2 || capacity > this.limits.capacityMax) throw new RoomError("bad_request");
    if (this.rooms.size >= this.limits.rooms) throw new RoomError("busy");
    this.checkUserRooms(conn.user);
    const room = new Room(token(9), token(18), capacity);
    this.rooms.set(room.id, room);
    this.admit(conn, room, id);
  }

  private join(conn: Conn, message: Message, id: string | null) {
    const room = typeof message.room === "string" ? this.rooms.get(message.room) : undefined;
    // One error for a missing room and a wrong invite, so room ids reveal nothing.
    if (!room || typeof message.invite !== "string" || !sameSecret(message.invite, room.invite)) throw new RoomError("not_found");
    const seat = this.seatFor(room, conn);
    if (conn.member && conn.member !== seat) throw new RoomError("already_in_room");
    if (seat) return this.attach(conn, room, seat, id);
    if (room.members.size >= room.capacity) throw new RoomError("room_full");
    this.checkUserRooms(conn.user);
    this.admit(conn, room, id);
  }

  /**
   * The seat this launch, or this player from a reopened page, already has. A reload is a new launch session, so a seat is
   * also the player's: first one whose socket dropped, then, in a full room, one whose old socket was not yet seen to close.
   */
  private seatFor(room: Room, { user, sid }: Conn) {
    const members = Array.from(room.members.values());
    const mine = members.filter((member) => member.user === user);
    const seat = mine.find((member) => member.sid === sid) ?? mine.find((member) => !this.seats.has(member))
      ?? (members.length >= room.capacity ? mine[0] : undefined);
    if (seat) seat.sid = sid;
    return seat;
  }

  private admit(conn: Conn, room: Room, id: string | null) {
    const member: Member = { id: token(6), sid: conn.sid, user: conn.user, guest: conn.guest, ready: false, expiresAt: null, acked: {} };
    room.admit(member);
    this.attach(conn, room, member, id);
  }

  private attach(conn: Conn, room: Room, member: Member, id: string | null) {
    member.expiresAt = null;
    const previous = this.seats.get(member);
    this.seats.set(member, conn);
    if (previous && previous !== conn) {
      previous.room = previous.member = null;
      this.close(previous, 4409, "replaced by a newer connection");
    }
    conn.room = room;
    conn.member = member;
    conn.replayed = room.pending(member).count;
    this.touch(room);
    this.commit();
    // A promise like an ack, so it had to be saved first. The seat is held, and the player tries again.
    if (this.unsaved(room.id, member.id)) return this.close(conn, 1011, "server error");
    const { sent } = room.stream(member.id);
    this.send(conn, { t: "room.joined", id, room: room.id, invite: room.invite, you: member.id, sent });
    const others = Array.from(room.streams).filter(([sender]) => sender !== member.id);
    for (const [from, stream] of others) {
      for (const { seq, data } of stream.after(member.acked[from] ?? 0)) this.send(conn, { t: "room.message", from, seq, data });
    }
    for (const [from, { snapshots }] of others) {
      for (const [snapshot, data] of snapshots) this.send(conn, { t: "room.message", from, snapshot, data });
    }
    this.broadcast(room);
  }

  private ready(conn: Conn, message: Message) {
    const { room, member } = this.seatOf(conn);
    member.ready = message.ready === undefined || message.ready === true;
    if (member.ready) this.end(room, member.id, QUIT);
    this.touch(room);
    this.broadcast(room);
    const members = Array.from(room.members.values());
    if (members.length !== room.capacity || !members.every((each) => each.ready && this.seats.has(each))) return;
    room.match += 1;
    room.players = room.capacity === 2 ? members.map(({ id, user, guest }) => ({ id, user, guest })) : [];
    room.ends.clear();
    room.decided = !room.players.length;
    // Chosen now and saved with the room, so that a match decided again after a crash is still the same match.
    room.result = crypto.randomUUID();
    const seed = crypto.getRandomValues(new Uint32Array(1))[0] >>> 1;
    for (const each of members) {
      each.ready = false;
      this.tell(each, { t: "room.start", match: room.match, seed });
    }
    this.broadcast(room);
  }

  private leave(conn: Conn, id: string | null) {
    const { room, member } = this.seatOf(conn);
    conn.room = conn.member = null;
    this.remove(room, member);
    this.send(conn, { t: "room.left", id, room: room.id });
  }

  private relay(conn: Conn, message: Message) {
    const { room, member } = this.seatOf(conn);
    const { data, seq } = message;
    const size = typeof data === "string" ? payloadSize(data) : null;
    if (typeof data !== "string" || size === null) throw new RoomError("bad_request");
    if (size > this.limits.payloadBytes) throw new RoomError("payload_too_large", { limit: this.limits.payloadBytes });
    const stream = room.stream(member.id);
    const others = Array.from(room.members.values()).filter((other) => other !== member);
    if ("snapshot" in message) {
      const { snapshot } = message;
      if (typeof snapshot !== "string" || !snapshot.length || snapshot.length > 32) throw new RoomError("bad_request");
      if (!stream.snapshots.has(snapshot) && stream.snapshots.size >= this.limits.snapshotKeys) throw new RoomError("too_many_snapshots");
      stream.snapshots.set(snapshot, data);
      this.touchSnapshots(room.id, member.id, "lazy");
      for (const other of others) this.tell(other, { t: "room.message", from: member.id, snapshot, data });
      return;
    }
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) throw new RoomError("bad_request");
    if (seq > stream.sent + 1) throw new RoomError("seq_gap", { expected: stream.sent + 1 });
    if (seq <= stream.sent) {
      // A repeat is acknowledged, never relayed twice.
      this.owedAcks.push({ conn, seq: stream.sent, room: room.id, member: member.id });
      this.commitBy("soon");
      return;
    }
    stream.push(data);
    this.owedAcks.push({ conn, seq, room: room.id, member: member.id });
    this.touchStream(room.id, member.id, "soon");
    for (const other of others) {
      const { count, bytes } = room.pending(other);
      const live = this.seats.get(other);
      if (count > this.limits.pendingMessages || bytes > this.limits.pendingBytes) this.drop(room, other);
      else if (live && count > this.limits.outbox + live.replayed) this.close(live, 4503, "slow consumer");
      else this.tell(other, { t: "room.message", from: member.id, seq, data });
    }
    room.trim(member.id);
    this.observe(room, member, data);
  }

  private acknowledge(conn: Conn, { from, seq }: Message) {
    const { room, member } = this.seatOf(conn);
    const stream = typeof from === "string" && from !== member.id ? room.streams.get(from) : undefined;
    if (!stream || typeof from !== "string" || typeof seq !== "number" || !Number.isInteger(seq)) return;
    const acked = Math.min(seq, stream.sent);
    if (acked <= (member.acked[from] ?? 0)) return;
    member.acked[from] = acked;
    room.trim(from);
    this.touch(room, "lazy");
    this.touchStream(room.id, from, "lazy");
  }

  // Results

  private observe(room: Room, member: Member, data: string) {
    if (!this.plays(room, member.id)) return;
    const message = decodeJson(data);
    if (isRecord(message) && message.k === "end" && message.m === room.match) this.end(room, member.id, readEnd(message));
  }

  /** Whether this member still owes the current match its end. */
  private plays(room: Room, member: string) {
    return !room.decided && !room.ends.has(member) && room.players.some(({ id }) => id === member);
  }

  private end(room: Room, member: string, end: End) {
    if (!this.plays(room, member)) return;
    room.ends.set(member, end);
    this.touch(room);
    if (room.ends.size === room.players.length) this.decide(room);
  }

  private forfeit(room: Room, member: Member) {
    if (room.decided || !room.players.some(({ id }) => id === member.id)) return;
    if (!room.ends.has(member.id)) room.ends.set(member.id, QUIT);
    for (const { id } of room.players) if (!room.ends.has(id)) room.ends.set(id, WON);
    this.decide(room);
  }

  private decide(room: Room) {
    room.decided = true;
    this.touch(room);
    const [first, second] = room.players;
    // A guest, or a player against their own account, is judged but never recorded.
    if (first.user === second.user || [first, second].some(({ user, guest }) => guest || user.startsWith("g."))) return;
    const now = Date.now();
    const outcome = judge(room.ends.get(first.id) ?? QUIT, room.ends.get(second.id) ?? QUIT);
    const result: MatchResult = { id: room.result, first: first.user, second: second.user, outcome, at: now, attempts: 0, nextAt: now };
    this.results.set(result.id, result);
    // Saved with the room that it came from, in one commit, and kept until the Commons API has it.
    this.touchResult(result.id);
    this.arm(now);
  }

  /** Two players who both never came back leave no winner. Removing them one by one would name whoever went last. */
  private abandon(room: Room, now: number) {
    if (room.decided) return;
    const gone = ({ id }: { id: string }) => {
      const expiresAt = room.members.get(id)?.expiresAt ?? null;
      return expiresAt !== null && expiresAt <= now;
    };
    if (!room.players.every(gone)) return;
    room.decided = true;
    this.touch(room);
  }

  /** Sends what is due, as far as there is place. */
  private deliver() {
    const now = Date.now();
    const { atOnce, firstRetryMs, mostRetryMs } = this.delivery;
    const due = Array.from(this.results.values()).filter(({ id, nextAt }) => nextAt <= now && !this.sending.has(id))
      .slice(0, Math.max(0, atOnce - this.sending.size));
    for (const result of due) {
      result.attempts += 1;
      result.nextAt = now + Math.min(mostRetryMs, firstRetryMs * 2 ** (result.attempts - 1));
      this.touchResult(result.id);
    }
    this.settle();
    // One that is not saved yet waits for its next turn. After a crash its match could be decided again.
    for (const result of due) if (!this.dirty.has(resultKey(result.id))) this.ctx.waitUntil(this.deliverOne(result));
    this.armNext();
  }

  private async deliverOne(result: MatchResult) {
    this.sending.set(result.id, Date.now() + this.delivery.timeoutMs + SECOND);
    const status = await this.post(result);
    this.sending.delete(result.id);
    const ok = status >= 200 && status < 300;
    if (!ok) console.warn(`Match result not taken: HTTP ${status}, attempt ${result.attempts}`);
    if (ok || NEVER.has(status) || Date.now() - result.at >= this.delivery.keepMs) {
      this.results.delete(result.id);
      this.touchResult(result.id);
    }
    // Its place is free for a result that waited for one.
    this.deliver();
  }

  /** The API's status, or 0 when it did not answer. */
  private async post({ id, first, second, outcome }: MatchResult) {
    const secret = usable(this.env.ARCADE_ROOMS_SECRET);
    if (!secret) return 0;
    const body = JSON.stringify({ v: 1, match_id: id, first_user: first, second_user: second, outcome });
    // Not `AbortSignal.timeout`: its timer runs on after the answer, and a timer keeps the object from hibernating.
    const late = new AbortController();
    const timer = setTimeout(() => { late.abort(); }, this.delivery.timeoutMs);
    try {
      const url = new URL(this.env.COMMONS_CALLBACK_URL);
      const response = await fetch(url, {
        method: "POST", body, redirect: "manual", signal: late.signal,
        headers: { "Content-Type": "application/json", [SIGNATURE_HEADER]: await signRequest(secret, "POST", url.pathname + url.search, body, Date.now()) },
      });
      await response.body?.cancel();
      return response.status;
    } catch {
      return 0;
    } finally {
      clearTimeout(timer);
    }
  }

  // Membership

  /** A member that cannot keep up would break the reliable stream, so it goes. */
  private drop(room: Room, member: Member) {
    const conn = this.seats.get(member);
    if (conn) conn.room = conn.member = null;
    this.remove(room, member);
    if (conn) this.close(conn, 4503, "too far behind");
  }

  private remove(room: Room, member: Member) {
    this.forfeit(room, member);
    this.seats.delete(member);
    const streams = Array.from(room.streams.keys());
    room.remove(member);
    if (!room.members.size) {
      this.rooms.delete(room.id);
      room.streams.clear();
    }
    for (const sender of streams) this.touchStream(room.id, sender);
    this.touchSnapshots(room.id, member.id, "now");
    this.touch(room);
    this.broadcast(room);
  }

  private stateFor(room: Room, member: Member) {
    return { t: "room.state", room: room.id, capacity: room.capacity, match: room.match, you: member.id,
      members: Array.from(room.members.values()).map((each) => ({ id: each.id, ready: each.ready, connected: this.seats.has(each) })) };
  }

  private broadcast(room: Room) {
    for (const member of Array.from(room.members.values())) this.tell(member, this.stateFor(room, member));
  }

  private tell(member: Member, message: Record<string, unknown>) {
    const conn = this.seats.get(member);
    if (conn) this.send(conn, message);
  }

  // Commits

  private touch(room: Room, when: When = "now") {
    this.mark(roomKey(room.id), when, () => this.saveRoom(room.id));
  }

  private touchStream(room: string, member: string, when: When = "now") {
    this.mark(streamKey(room, member), when, () => this.saveStream(room, member));
  }

  private touchSnapshots(room: string, member: string, when: When) {
    this.mark(snapshotsKey(room, member), when, () => this.saveSnapshots(room, member));
  }

  private touchResult(id: string) {
    this.mark(resultKey(id), "now", () => this.put(resultKey(id), this.results.get(id)));
  }

  private mark(key: string, when: When, save: () => void) {
    const at = when === "lazy" ? Date.now() + this.limits.lazyCommitMs : 0;
    this.dirty.set(key, { save, at: Math.min(at, this.dirty.get(key)?.at ?? at) });
    this.commitBy(when);
  }

  private put(key: string, value: unknown) {
    if (value === undefined) this.kv.delete(key);
    else this.kv.put(key, value);
  }

  private saveRoom(id: string) { this.put(roomKey(id), this.rooms.get(id)?.toRow()); }

  private saveSnapshots(room: string, member: string) {
    const snapshots = this.rooms.get(room)?.streams.get(member)?.snapshots;
    this.put(snapshotsKey(room, member), snapshots?.size ? snapshots : undefined);
  }

  /**
   * Writes only what is new, as one chunk, and deletes the chunks that everybody has. The `stream:` row matters once no
   * chunk is left to say how far the stream came. `stored` follows each write, so a save that failed halfway can go on.
   */
  private saveStream(room: string, member: string) {
    const key = streamKey(room, member);
    const stream = this.rooms.get(room)?.streams.get(member);
    const stored = this.stored.get(key) ?? { sent: 0, chunks: [], seq: 0 };
    this.stored.set(key, stored);
    if (stream) {
      const { sent, total } = stream;
      const fresh = stream.after(stored.seq);
      if (fresh.length) {
        this.kv.put(chunkKey(room, member, sent), fresh);
        stored.chunks.push(sent);
        stored.seq = sent;
      } else if (!stream.log.length && stored.sent !== sent) {
        this.kv.put(key, { sent, total });
        stored.sent = stored.seq = sent;
      }
    }
    const first = stream ? stream.log[0]?.seq ?? Infinity : Infinity;
    while (stored.chunks.length && stored.chunks[0] < first) {
      this.kv.delete(chunkKey(room, member, stored.chunks[0]));
      stored.chunks.shift();
    }
    if (stream) return;
    this.kv.delete(key);
    this.stored.delete(key);
  }

  /** Whether the last commit could not save this member's stream, or the room without which it is worth nothing. */
  private unsaved(room: string, member: string) {
    return this.dirty.get(roomKey(room))?.at === 0 || this.dirty.get(streamKey(room, member))?.at === 0;
  }

  /** "soon" is at once in a quiet hub, and in groups in a busy one, because each row written counts against a daily limit. */
  private commitBy(when: When) {
    const now = Date.now();
    const at = { now: 0, soon: Math.max(now, this.committedAt + this.limits.commitMs), lazy: now + this.limits.lazyCommitMs }[when];
    this.commitAt = Math.min(this.commitAt, at);
  }

  /** Ends every event: commits what is due, and sets the timer for the rest. */
  private settle() {
    if (this.waking) {
      this.waking = false;
      this.armNext();
    }
    if (this.commitAt <= Date.now()) this.commit();
    if (this.commitAt === Infinity || (this.timer && this.timer.at <= this.commitAt)) return;
    if (this.timer) clearTimeout(this.timer.id);
    this.timer = { at: this.commitAt, id: setTimeout(() => { this.commit(); this.settle(); }, Math.max(0, this.commitAt - Date.now())) };
  }

  private commit() {
    if (this.timer) clearTimeout(this.timer.id);
    this.timer = null;
    this.commitAt = Infinity;
    const now = this.committedAt = Date.now();
    let failed = false;
    for (const [key, { save, at }] of this.dirty) {
      if (at > now) {
        this.commitAt = Math.min(this.commitAt, at);
        continue;
      }
      try {
        save();
        this.dirty.delete(key);
      } catch (error) {
        failed = true;
        // The key names a room, so only its kind is written down.
        console.error(`Arcade room ${key.split(":")[0]} not saved`, error instanceof Error ? error.name : "unknown");
      }
    }
    this.failures = failed ? this.failures + 1 : 0;
    if (failed) {
      this.commitAt = Math.min(this.commitAt, now + Math.min(SAVE_RETRY.mostMs, SAVE_RETRY.firstMs * 2 ** (this.failures - 1)));
      this.arm(this.commitAt);
    }
    const acks = this.owedAcks;
    this.owedAcks = acks.filter(({ conn, room, member }) => !conn.closed && this.unsaved(room, member));
    const waiting = new Set(this.owedAcks);
    // The runtime holds back what is sent after a write until that write is safe.
    for (const ack of acks) if (!waiting.has(ack)) this.send(ack.conn, { t: "ack", seq: ack.seq });
  }

  // Deadlines. One alarm serves them all, and it is only ever moved earlier: a deadline that moved later is found when it rings.

  private arm(deadline: number) {
    // An alarm set from its own handler for the very time that is ringing is no change to the runtime, so it never rings.
    const at = Math.max(deadline, this.rangAt + 1);
    if (this.waking || (this.alarmAt !== null && this.alarmAt <= at)) return;
    this.alarmAt = at;
    this.ctx.waitUntil(this.ctx.storage.setAlarm(at).catch(() => { if (this.alarmAt === at) this.alarmAt = null; }));
  }

  private deadline(conn: Conn) {
    return conn.seen + (conn.greeted ? this.limits.idleMs : this.limits.helloMs);
  }

  private armNext() {
    const times = Array.from(this.conns.values()).map((conn) => this.deadline(conn));
    for (const room of this.rooms.values()) for (const { expiresAt } of room.members.values()) if (expiresAt !== null) times.push(expiresAt);
    // A result on its way counts too: if the object starts again before the answer, only the alarm knows of it.
    // One that waits for a place has to wait for the first of those.
    const place = this.sending.size < this.delivery.atOnce ? 0 : Math.min(...this.sending.values());
    for (const { id, nextAt } of this.results.values()) times.push(Math.max(nextAt, this.sending.get(id) ?? place));
    if (this.failures) times.push(this.commitAt);
    if (times.length) this.arm(times.reduce((least, at) => Math.min(least, at)));
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.rangAt = Math.max(now, this.alarmAt ?? 0);
    this.alarmAt = null;
    for (const conn of Array.from(this.conns.values())) if (this.deadline(conn) <= now) this.close(conn, 4408, "idle");
    for (const room of Array.from(this.rooms.values())) {
      this.abandon(room, now);
      for (const member of Array.from(room.members.values())) if (member.expiresAt !== null && member.expiresAt <= now) this.remove(room, member);
    }
    this.settle();
    // Does not wait for the answers: an API that hangs must not hold back the next deadline.
    this.deliver();
  }
}
