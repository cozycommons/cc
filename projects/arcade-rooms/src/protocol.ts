/** The rooms envelope of docs/cozy-arcade.md ("Rooms and relay"), as projects/commons/backend/arcade/rooms.py speaks it. */
export const LIMITS = {
  capacityMax: 4,
  frameBytes: 8192,
  payloadBytes: 4096,
  ratePerS: 60,
  burst: 120,
  pendingMessages: 1024,
  /** Not in rooms.py. The object has 128 MB for every room, so what one slow member may hold back is bounded in bytes too. */
  pendingBytes: 1024 * 1024,
  /** Reliable messages a live socket may be behind by, on top of what its join replayed. */
  outbox: 256,
  snapshotKeys: 8,
  graceMs: 30_000,
  helloMs: 5_000,
  idleMs: 120_000,
  rooms: 500,
  roomsPerUser: 4,
  socketsPerUser: 8,
  /** An `ack` promises that the message survives a crash, so it waits for the next commit. Each commit costs row writes. */
  commitMs: 500,
  /** Losing these repeats some messages after a crash, which receivers already ignore. */
  lazyCommitMs: 5_000,
};
export type Limits = typeof LIMITS;

export type Message = Record<string, unknown> & { t: string };
export type Kind = "text" | "stream";
export type Outcome = "win" | "lose" | "draw";
/** One player's own report of how the match ended, cut down to what judge() reads. */
export interface End { reason: string; t: number; kod: number; sent: number; height: number }

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const LOSSES = new Set(["topout", "ko", "quit"]);
const HEADER_BYTES = 4;

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function parse(text: string): Message | null {
  try {
    const message: unknown = JSON.parse(text);
    return isRecord(message) && typeof message.t === "string" ? message as Message : null;
  } catch {
    return null;
  }
}

export const byteLength = (text: string) => encoder.encode(text).length;

/** A uint32 big-endian length, then that many bytes of UTF-8 JSON. */
export function frame(text: string) {
  const body = encoder.encode(text);
  const bytes = new Uint8Array(HEADER_BYTES + body.length);
  new DataView(bytes.buffer).setUint32(0, body.length);
  bytes.set(body, HEADER_BYTES);
  return bytes;
}

/** The length the next frame declares, or null until its header is whole. */
export const declaredSize = (buffer: Uint8Array) => (
  buffer.length < HEADER_BYTES ? null : new DataView(buffer.buffer, buffer.byteOffset, HEADER_BYTES).getUint32(0));

export function hasFrame(buffer: Uint8Array) {
  const size = declaredSize(buffer);
  return size !== null && buffer.length >= HEADER_BYTES + size;
}

export function takeFrame(buffer: Uint8Array, size: number): { text: string | null; rest: Uint8Array } {
  const end = HEADER_BYTES + size;
  const rest = buffer.subarray(end);
  try {
    return { text: decoder.decode(buffer.subarray(HEADER_BYTES, end)), rest };
  } catch {
    return { text: null, rest };
  }
}

export function joinBytes(first: Uint8Array | null, second: Uint8Array) {
  if (!first?.length) return second;
  const all = new Uint8Array(first.length + second.length);
  all.set(first);
  all.set(second, first.length);
  return all;
}

/** How many bytes strict base64 text holds, or null when it is not base64. */
export function payloadSize(data: string) {
  if (!BASE64.test(data)) return null;
  return data.length / 4 * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
}

export function decodeJson(data: string): unknown {
  try {
    return JSON.parse(decoder.decode(Uint8Array.from(atob(data), (each) => each.charCodeAt(0))));
  } catch {
    return null;
  }
}

function whole(value: unknown) {
  if (typeof value === "boolean") return Number(value);
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0;
}

export const readEnd = ({ reason, t, kod, sent, height }: Record<string, unknown>): End => ({
  reason: typeof reason === "string" ? reason.slice(0, 16) : "", t: whole(t), kod: whole(kod), sent: whole(sent), height: whole(height),
});

/** The match as the movie's BattleRoom.judge decides it: a loss, then knock-outs taken, lines sent and the lower stack. */
export function judge(mine: End, theirs: End): Outcome {
  const lost = LOSSES.has(mine.reason);
  const theyLost = LOSSES.has(theirs.reason);
  if (lost && theyLost) return mine.t === theirs.t ? "draw" : mine.t < theirs.t ? "lose" : "win";
  if (lost) return "lose";
  if (theyLost) return "win";
  if (mine.kod !== theirs.kod) return mine.kod < theirs.kod ? "win" : "lose";
  if (mine.sent !== theirs.sent) return mine.sent > theirs.sent ? "win" : "lose";
  if (mine.height !== theirs.height) return mine.height < theirs.height ? "win" : "lose";
  return "draw";
}

export function token(bytes: number) {
  const raw = String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes)));
  return btoa(raw).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
