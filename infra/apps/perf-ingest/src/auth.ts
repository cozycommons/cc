const TICKET = /^pt1\.([A-Za-z0-9_-]{1,256})\.([A-Za-z0-9_-]{43})$/;
const PLAYER = /^[0-9a-f]{16}$/;
const text = new TextEncoder();

const keyOf = (secret: string, use: "sign" | "verify") => (
  crypto.subtle.importKey("raw", text.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [use]));
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
const fromBase64Url = (value: string) => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (each) => each.charCodeAt(0));

/** The player's pseudonym in a ticket that projects/commons/backend/cozy_perf/ticket.py signed, or null. */
export async function playerOf(ticket: unknown, secret: string, now: number): Promise<string | null> {
  const [, payload, signature] = (typeof ticket === "string" && TICKET.exec(ticket)) || [];
  if (!payload) return null;
  if (!await crypto.subtle.verify("HMAC", await keyOf(secret, "verify"), fromBase64Url(signature), text.encode(`pt1.${payload}`))) return null;
  try {
    const { u: player, e: expires } = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
    return typeof player === "string" && PLAYER.test(player) && Number.isInteger(expires) && expires * 1000 > now ? player : null;
  } catch {
    return null;
  }
}

export async function signedBatch(body: Uint8Array<ArrayBuffer>, signature: string, secret: string) {
  const bytes = Uint8Array.from(signature.match(/../g) ?? [], (pair) => parseInt(pair, 16));
  return crypto.subtle.verify("HMAC", await keyOf(secret, "verify"), bytes, body);
}

/** Compares digests, so the time it takes says nothing about the key or its length. */
export async function sameText(a: string, b: string) {
  const [first, second] = await Promise.all([a, b].map((each) => crypto.subtle.digest("SHA-256", text.encode(each))));
  return crypto.subtle.timingSafeEqual(first, second);
}

/** One home has many IPv6 addresses but, as a rule, one /64. */
function network(address: string) {
  if (!address.includes(":") || address.includes(".")) return address;
  const [head, tail] = address.toLowerCase().split("::");
  const [left, right] = [head, tail ?? ""].map((part) => part.split(":").filter(Boolean));
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array<string>(zeros).fill("0"), ...right].slice(0, 4).map((part) => part.replace(/^0+(?=.)/, "")).join(":");
}

/** Who a signed-out sender is for rate limits: a keyed hash that changes each day and is never stored. */
export async function subjectOf(address: string, secret: string, now: number) {
  const day = new Date(now).toISOString().slice(0, 10);
  return hex(await crypto.subtle.sign("HMAC", await keyOf(secret, "sign"), text.encode(`address|${day}|${network(address)}`))).slice(0, 16);
}
