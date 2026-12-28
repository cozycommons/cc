const TICKET = /^rt1\.([A-Za-z0-9_-]{1,2048})\.([A-Za-z0-9_-]{43})$/;
const SIGNATURE = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/;
const SHORTEST_SECRET = 32;
const MOST_SKEW_S = 300;
export const SIGNATURE_HEADER = "X-Arcade-Rooms-Signature";
const text = new TextEncoder();

export interface Ticket {
  kind: "room" | "coop";
  sub: string;
  sid: string;
  game: string;
  name: string;
  guest: boolean;
  exp: number;
}

/** A secret that is missing or too short is no secret, so everything that needs it stays shut. */
export const usable = (secret: string | undefined) => (secret && secret.length >= SHORTEST_SECRET ? secret : null);

const keyOf = (secret: string, use: "sign" | "verify") => (
  crypto.subtle.importKey("raw", text.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [use]));
const fromBase64Url = (value: string) => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (each) => each.charCodeAt(0));
const isName = (value: unknown, most: number): value is string => typeof value === "string" && value.length > 0 && value.length <= most;

/** The claims of a ticket that projects/commons/backend/arcade/rooms_worker.py signed, or null. */
export async function readTicket(value: string | null | undefined, kind: Ticket["kind"], secret: string, now: number): Promise<Ticket | null> {
  const [, payload, signature] = TICKET.exec(value ?? "") ?? [];
  if (!payload) return null;
  if (!await crypto.subtle.verify("HMAC", await keyOf(secret, "verify"), fromBase64Url(signature), text.encode(`rt1.${payload}`))) return null;
  try {
    const claims = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
    const { sub, sid, game, name, guest, exp } = claims;
    if (claims.v !== 1 || claims.kind !== kind || !isName(sub, 64) || !isName(sid, 64) || !isName(game, 64) || typeof name !== "string"
      || typeof guest !== "boolean" || !Number.isSafeInteger(exp) || exp * 1000 <= now) return null;
    return { kind, sub, sid, game, name: name.slice(0, 64), guest, exp };
  } catch {
    return null;
  }
}

// The method and target are signed too, so a signature for one call cannot be used for another.
const signedText = (at: number | string, method: string, target: string, body: string) => (
  text.encode(`arcade-rooms\n${at}\n${method}\n${target}\n${body}`));

export async function signRequest(secret: string, method: string, target: string, body: string, now: number) {
  const at = Math.floor(now / 1000);
  const mac = await crypto.subtle.sign("HMAC", await keyOf(secret, "sign"), signedText(at, method, target, body));
  return `t=${at},v1=${Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export async function isSigned(header: string | null, secret: string, method: string, target: string, body: string, now: number) {
  const [, at, mac] = SIGNATURE.exec(header ?? "") ?? [];
  if (!at || Math.abs(now / 1000 - Number(at)) > MOST_SKEW_S) return false;
  const bytes = Uint8Array.from(mac.match(/../g) ?? [], (pair) => parseInt(pair, 16));
  return crypto.subtle.verify("HMAC", await keyOf(secret, "verify"), bytes, signedText(at, method, target, body));
}

export function sameSecret(a: string, b: string) {
  const [first, second] = [text.encode(a), text.encode(b)];
  return first.length === second.length && crypto.subtle.timingSafeEqual(first, second);
}
