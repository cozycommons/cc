import { DurableObject } from "cloudflare:workers";
import { CALLER, type Env } from "./env";
import { byteLength, isRecord, parse } from "./protocol";

const MINUTE = 60_000;
export const COOP = {
  idleMs: 15 * MINUTE,
  rooms: 200,
  roomsPerUser: 5,
  signals: 256,
  signalBytes: 32 * 1024,
  /** A poll every second must not be a row written every second. */
  touchMs: MINUTE,
};
export type CoopLimits = typeof COOP;
export type Role = "host" | "guest";
export type SignalKind = "offer" | "answer" | "ice";
export interface Signal { from: Role; kind: SignalKind; payload: Record<string, unknown> | null }
export interface Refusal { status: number; detail: string }
export type Reply<T> = { ok: T } | { refused: Refusal };
export interface Entry { code: string; game: string; host: string; name: string; guest: string | null; createdAt: number; touchedAt: number; signals: number }
interface RoomRecord extends Entry { pendingOffer?: number | null }

const refuse = (status: number, detail: string) => ({ refused: { status, detail } });
const UNKNOWN = refuse(404, "Unknown co-op room");
const LIMIT = refuse(429, "Co-op room limit reached for this player");
const TAKEN = refuse(403, "Guest seat unavailable");
const EXISTS = refuse(409, "Co-op room already exists");
export const SIGNAL_KINDS: readonly string[] = ["offer", "answer", "ice"];
export const isKind = (value: unknown): value is SignalKind => typeof value === "string" && SIGNAL_KINDS.includes(value);

export const summary = ({ code, game, name, createdAt, signals }: Entry) => (
  { room: code, game_id: game, host_name: name, created_at: Math.floor(createdAt / 1000), signals });

type Row = { code: string; game: string; host: string; name: string; guest: string | null; created_at: number; touched_at: number; signals: number };
const fromRow = ({ created_at: createdAt, touched_at: touchedAt, ...row }: Row): Entry => ({ ...row, createdAt, touchedAt });

/** Which rooms there are, for the lobby and the limits. Each room is the truth about itself, and repairs its row here. */
export class CoopIndexDO extends DurableObject<Env> {
  protected limits: CoopLimits = COOP;
  private readonly opening = new Set<string>();
  private readonly released = new Map<string, { createdAt: number; releasedAt: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS rooms (
      code TEXT PRIMARY KEY, game TEXT NOT NULL, host TEXT NOT NULL, name TEXT NOT NULL, guest TEXT,
      created_at INTEGER NOT NULL, touched_at INTEGER NOT NULL, signals INTEGER NOT NULL
    ) WITHOUT ROWID`);
  }

  /** At most 200 rows, so every question reads them all. */
  private rows() {
    const { sql } = this.ctx.storage;
    const cutoff = Date.now() - this.limits.idleMs;
    for (const [code, room] of this.released) {
      if (room.releasedAt < cutoff) this.released.delete(code);
    }
    sql.exec("DELETE FROM rooms WHERE touched_at < ?", cutoff);
    return sql.exec<Row>("SELECT * FROM rooms").toArray().map(fromRow);
  }

  private full(rows: Entry[], user: string) {
    return rows.filter(({ host, guest }) => host === user || guest === user).length >= this.limits.roomsPerUser;
  }

  async create(entry: Entry): Promise<Reply<true>> {
    const rows = this.rows();
    if (rows.some(({ code }) => code === entry.code)) return EXISTS;
    const key = JSON.stringify([entry.host, entry.game]);
    if (this.opening.has(key)) return EXISTS;
    const previous = rows.filter(({ host, game }) => host === entry.host && game === entry.game);
    const remaining = rows.filter(row => !previous.includes(row));
    if (this.full(remaining, entry.host)) return LIMIT;
    if (remaining.length >= this.limits.rooms) return refuse(503, "Co-op room limit reached");
    this.report(entry);
    this.opening.add(key);
    try {
      const opened = await this.env.COOP.getByName(`coop:${entry.code}`).open(entry).catch((error) => {
        this.cancelOpen(entry.code, entry.createdAt);
        throw error;
      });
      if ("refused" in opened) return opened;
      for (const { code, createdAt } of previous) {
        await this.env.COOP.getByName(`coop:${code}`).close(entry.host, createdAt).catch(() => {});
        this.release(code, createdAt);
      }
      return { ok: true };
    } finally {
      this.opening.delete(key);
    }
  }

  /** Gives the one guest seat to whoever asks first. */
  claim(entry: Entry, user: string): Reply<true> {
    const rows = this.rows();
    const row = rows.find(({ code }) => code === entry.code);
    // A newer room took the code while this call was on its way.
    if (row && row.createdAt > entry.createdAt) return UNKNOWN;
    const guest = row?.createdAt === entry.createdAt ? row.guest : null;
    if (guest !== null) return guest === user ? { ok: true } : TAKEN;
    if (this.full(rows, user)) return LIMIT;
    this.report({ ...entry, guest: user });
    return { ok: true };
  }

  /**
   * What a room says about itself. It may have been sent before the guest came, so it never empties a seat, and one
   * from an older room with this code changes nothing.
   */
  report({ code, game, host, name, guest, createdAt, touchedAt, signals }: Entry): void {
    if (createdAt <= (this.released.get(code)?.createdAt ?? -1)) return;
    this.ctx.storage.sql.exec(`INSERT INTO rooms (code, game, host, name, guest, created_at, touched_at, signals) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (code) DO UPDATE SET game = excluded.game, host = excluded.host, name = excluded.name,
        guest = CASE WHEN excluded.created_at = rooms.created_at THEN COALESCE(excluded.guest, rooms.guest) ELSE excluded.guest END,
        created_at = excluded.created_at, touched_at = excluded.touched_at, signals = excluded.signals
      WHERE excluded.created_at >= rooms.created_at`,
      code, game, host, name, guest, createdAt, touchedAt, signals);
  }

  /** A rejected reservation must not suppress reports from the live room that owns this code. */
  cancelOpen(code: string, createdAt: number): void {
    this.ctx.storage.sql.exec("DELETE FROM rooms WHERE code = ? AND created_at = ?", code, createdAt);
  }

  /** Forgets one room, including reports still in flight, but not a newer one with its code. */
  release(code: string, createdAt: number): void {
    this.cancelOpen(code, createdAt);
    if (createdAt > (this.released.get(code)?.createdAt ?? -1)) {
      this.released.set(code, { createdAt, releasedAt: Date.now() });
    }
  }

  list(game: string | null) {
    return this.rows().filter((row) => row.guest === null && (game === null || row.game === game))
      .sort((a, b) => b.createdAt - a.createdAt).map(summary);
  }
}

export interface CoopCaller { user: string; role: Role; since: number }

const ROOM = "room";
const signalKey = (seq: number) => `signal:${String(seq).padStart(4, "0")}`;
const PING = JSON.stringify({ t: "ping" });
const PONG = JSON.stringify({ t: "pong" });

/** One WebRTC introduction. Its storage is empty until the room opens and again once it closes, so a wrong code costs none. */
export class CoopRoomDO extends DurableObject<Env> {
  protected limits: CoopLimits = COOP;
  private touchedAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  private get index() { return this.env.COOP_INDEX.getByName("index"); }

  /** The room, unless there is none or it has been idle too long. */
  private room(): RoomRecord | null {
    const room = this.ctx.storage.kv.get<RoomRecord>(ROOM);
    return room && this.activeAt(room) + this.limits.idleMs > Date.now() ? room : null;
  }

  /** An open socket counts for as long as its page keeps pinging. */
  private activeAt(room: Entry) {
    const pings = this.ctx.getWebSockets().map((ws) => this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0);
    return Math.max(room.touchedAt, this.touchedAt, ...pings);
  }

  private touch(room: RoomRecord) {
    this.touchedAt = Date.now();
    if (this.touchedAt - room.touchedAt >= this.limits.touchMs) this.ctx.storage.kv.put(ROOM, { ...room, touchedAt: this.touchedAt });
  }

  async open(entry: Entry): Promise<Reply<true>> {
    const existing = this.room();
    if (existing) {
      // The index had forgotten this room. Put it back in place of the one that was just refused.
      await this.index.cancelOpen(entry.code, entry.createdAt);
      await this.index.report(existing);
      return EXISTS;
    }
    // An idle room is closed by its alarm, and this code can be used again before that rings.
    const { kv } = this.ctx.storage;
    for (const ws of this.ctx.getWebSockets()) this.shut(ws, 4408, "idle");
    for (const key of Array.from(kv.list({ prefix: "signal:" }), ([name]) => name)) kv.delete(key);
    this.touchedAt = entry.touchedAt;
    kv.put(ROOM, { ...entry, pendingOffer: null });
    await this.ctx.storage.setAlarm(Date.now() + this.limits.idleMs / 3);
    return { ok: true };
  }

  async close(user: string, createdAt?: number): Promise<Reply<true>> {
    const room = this.room();
    if (!room || (createdAt !== undefined && createdAt !== room.createdAt)) return { ok: true };
    if (room.host !== user) return refuse(403, "Only the room host can close it");
    for (const ws of this.ctx.getWebSockets()) this.shut(ws, 4410, "closed");
    this.touchedAt = 0;
    await Promise.all([this.ctx.storage.deleteAlarm(), this.ctx.storage.deleteAll()]);
    await this.index.release(room.code, room.createdAt).catch(() => {});
    return { ok: true };
  }

  private async seat(role: Role, user: string): Promise<Reply<RoomRecord>> {
    const room = this.room();
    if (!room) return UNKNOWN;
    if (role === "host") return room.host === user ? { ok: room } : refuse(403, "Only the room host can signal as host");
    if (room.host === user || (room.guest !== null && room.guest !== user)) return TAKEN;
    if (room.guest === user) return { ok: room };
    const claimed = await this.index.claim(room, user);
    if ("refused" in claimed) return claimed;
    // Other requests ran during that call: the room may have closed, or made way for another with the same code.
    const now = this.room();
    if (now?.createdAt !== room.createdAt) {
      await this.index.release(room.code, room.createdAt);
      return UNKNOWN;
    }
    // The index can forget a room and then give its seat away twice. The first one stored here has it.
    const seated: RoomRecord = { ...now, guest: now.guest ?? user };
    if (now.guest === null) this.ctx.storage.kv.put(ROOM, seated);
    this.ctx.waitUntil(this.index.report(seated).catch(() => {}));
    return seated.guest === user ? { ok: seated } : TAKEN;
  }

  async post(user: string, signal: Signal): Promise<Reply<number>> {
    const seat = await this.seat(signal.from, user);
    return "refused" in seat ? seat : this.add(signal);
  }

  private add(signal: Signal): Reply<number> {
    const room = this.room();
    if (!room) return UNKNOWN;
    if (room.signals >= this.limits.signals) return refuse(429, "Room signaling buffer full");
    const { kv } = this.ctx.storage;
    const seq = room.signals + 1;
    let pendingOffer = room.pendingOffer ?? null;
    if (signal.from === "host" && signal.kind === "offer") {
      pendingOffer = seq;
    } else if (signal.from === "guest" && signal.kind === "answer" && pendingOffer !== null) {
      const offer = kv.get<Signal>(signalKey(pendingOffer));
      const offerAttempt = offer?.payload?.attempt ?? null;
      const answerAttempt = signal.payload?.attempt ?? null;
      if (offerAttempt === answerAttempt) pendingOffer = null;
    }
    this.touchedAt = Date.now();
    const saved: RoomRecord = { ...room, signals: seq, touchedAt: this.touchedAt, pendingOffer };
    kv.put(signalKey(seq), signal);
    kv.put(ROOM, saved);
    for (const ws of this.ctx.getWebSockets(signal.from === "host" ? "guest" : "host")) this.push(ws, { t: "signal", seq, ...signal });
    // The lobby shows only rooms that still wait for a guest.
    if (saved.guest === null) this.ctx.waitUntil(this.index.report(saved).catch(() => {}));
    return { ok: seq };
  }

  async poll(user: string, role: Role, since: number): Promise<Reply<{ messages: Signal[]; next: number }>> {
    const seat = await this.seat(role, user);
    if ("refused" in seat) return seat;
    this.touch(seat.ok);
    const messages = this.signalsFor(role, since, seat.ok.pendingOffer ?? null).map(([, signal]) => signal);
    return { ok: { messages, next: seat.ok.signals } };
  }

  private signalsFor(role: Role, since: number, pendingOffer: number | null): [number, Signal][] {
    const found = this.ctx.storage.kv.list<Signal>({ prefix: "signal:", start: signalKey(Math.min(since, this.limits.signals) + 1) });
    return Array.from(found)
      .map(([key, signal]): [number, Signal] => [Number(key.slice("signal:".length)), signal])
      .filter(([seq, { from, kind }]) => from !== role && (role !== "guest" || kind !== "offer" || seq === pendingOffer));
  }

  // Sockets: the same signals, sent at once instead of polled.

  async fetch(request: Request): Promise<Response> {
    const { user, role, since }: CoopCaller = JSON.parse(request.headers.get(CALLER) ?? "null");
    const seat = await this.seat(role, user);
    if ("refused" in seat) return Response.json({ detail: seat.refused.detail }, { status: seat.refused.status });
    this.touch(seat.ok);
    for (const previous of this.ctx.getWebSockets(role)) this.shut(previous, 4409, "replaced by a newer connection");
    const { 0: client, 1: ws } = new WebSocketPair();
    this.ctx.acceptWebSocket(ws, [role]);
    ws.serializeAttachment({ user, role });
    this.push(ws, { t: "hello", role, next: seat.ok.signals });
    for (const [seq, signal] of this.signalsFor(role, since, seat.ok.pendingOffer ?? null)) this.push(ws, { t: "signal", seq, ...signal });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (typeof data !== "string") return this.shut(ws, 4400, "text frames only");
    if (byteLength(data) > this.limits.signalBytes) return this.shut(ws, 4413, "frame too large");
    const message = parse(data) ?? { t: "" };
    if (message.t === "ping") return this.push(ws, { t: "pong" });
    const { kind, payload = null } = message;
    if (message.t !== "signal" || !isKind(kind) || (payload !== null && !isRecord(payload))) return this.shut(ws, 4400, "invalid envelope");
    const { user, role }: Pick<CoopCaller, "user" | "role"> = ws.deserializeAttachment();
    const id = typeof message.id === "string" && message.id.length <= 64 ? message.id : null;
    const reply = await this.post(user, { from: role, kind, payload });
    this.push(ws, "ok" in reply ? { t: "ack", id, seq: reply.ok } : { t: "error", id, ...reply.refused });
  }

  webSocketClose(): void {}

  webSocketError(): void {}

  private push(ws: WebSocket, message: Record<string, unknown>) {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // It is closing. The page asks again with `since`.
    }
  }

  private shut(ws: WebSocket, code: number, reason: string) {
    try {
      ws.close(code, reason);
    } catch {
      // It closed first.
    }
  }

  async alarm(): Promise<void> {
    const room = this.ctx.storage.kv.get<Entry>(ROOM);
    if (!room) return;
    if (this.room()) {
      const current = { ...room, touchedAt: this.activeAt(room) };
      if (current.touchedAt !== room.touchedAt) this.ctx.storage.kv.put(ROOM, current);
      await this.ctx.storage.setAlarm(Math.min(Date.now() + this.limits.idleMs / 3, current.touchedAt + this.limits.idleMs));
      await this.index.report(current).catch(() => {});
      return;
    }
    for (const ws of this.ctx.getWebSockets()) this.shut(ws, 4408, "idle");
    await this.ctx.storage.deleteAll();
    // The index forgets idle rooms by itself too, so a failure here heals.
    await this.index.release(room.code, room.createdAt).catch(() => {});
  }
}
