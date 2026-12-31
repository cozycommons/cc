import { createHmac, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { expect } from "vitest";
import type { ArcadeRoomHubDO, CoopIndexDO, CoopRoomDO } from "./fixture";

export const SECRET = "test-only-rooms-secret-0123456789abcdef";
export const PLAY = "https://play.cozycommons.dev";
export const COMMONS = "https://cozycommons.dev";
export const API = "https://api.cozycommons.dev";
const NAME = "cc-arcade-rooms";
const CALLBACK = "/arcade/rooms/internal/match-result";

/** What a test may call on an object: the methods that `fixture.ts` adds. */
type Calls<T, Names extends keyof T> = { [Name in Names]: T[Name] extends (...args: infer Args) => infer Result ? (...args: Args) => Promise<Awaited<Result>> : never };
export type Json = Record<string, any>;

const base64url = (value: string) => Buffer.from(value).toString("base64url");
const mac = (value: string, secret: string) => createHmac("sha256", secret).update(value);

export function ticket(claims: Json = {}, secret = SECRET) {
  const all = { v: 1, kind: "room", sub: randomUUID(), sid: randomUUID(), game: "battle", name: "Sam", guest: false, exp: Math.floor(Date.now() / 1000) + 600, ...claims };
  const signed = `rt1.${base64url(JSON.stringify(all))}`;
  return `${signed}.${mac(signed, secret).digest("base64url")}`;
}

export function signature(method: string, target: string, body = "", { at = Math.floor(Date.now() / 1000), secret = SECRET } = {}) {
  return `t=${at},v1=${mac(`arcade-rooms\n${at}\n${method}\n${target}\n${body}`, secret).digest("hex")}`;
}

/** A Commons API that takes match results, or answers what a test tells it to. */
async function commons() {
  const taken: Json[] = [];
  const state = { status: 200, attempts: 0, most: 0, waiting: 0, taken, hold: null as Promise<void> | null };
  const read = async (request: IncomingMessage) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    return body;
  };
  const server = createServer(async (request, response) => {
    const body = await read(request);
    const header = String(request.headers["x-arcade-rooms-signature"]);
    const good = header === signature("POST", CALLBACK, body, { at: Number(/^t=(\d+)/.exec(header)?.[1]) });
    const status = !good || request.url !== CALLBACK ? 401 : state.status;
    state.attempts += 1;
    state.most = Math.max(state.most, state.waiting += 1);
    await state.hold;
    state.waiting -= 1;
    if (status === 200) taken.push(JSON.parse(body));
    response.writeHead(status).end("{}");
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  return { state, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${CALLBACK}`, stop: () => server.close() };
}

export async function start() {
  const api = await commons();
  const { outputFiles } = await build({
    entryPoints: [join(import.meta.dirname, "fixture.ts")], bundle: true, format: "esm", write: false, external: ["cloudflare:workers"],
  });
  const manifest = { mainModule: "worker.js", modules: { "worker.js": { type: "esm" as const, contents: outputFiles[0].text } } };
  const classes = { ROOMS: "ArcadeRoomHubDO", COOP: "CoopRoomDO", COOP_INDEX: "CoopIndexDO" };
  const text = (value: string) => ({ type: "text" as const, value });
  const rooms = (name: string, secret?: string) => ({ config: {
    compatibilityDate: "2026-12-01", name, manifest,
    env: {
      ...Object.fromEntries(Object.entries(classes).map(([binding, exportName]) => [binding, { type: "durable-object" as const, worker: name, exportName }])),
      ALLOWED_ORIGINS: text(`${COMMONS},${PLAY}`), ROOM_ORIGINS: text(`${COMMONS},${PLAY},${API}`), COMMONS_CALLBACK_URL: text(api.url), ...(secret === undefined ? {} : { ARCADE_ROOMS_SECRET: text(secret) }),
    },
    exports: Object.fromEntries(Object.values(classes).map((name) => [name, { type: "durable-object" as const, storage: "sqlite" as const }])),
  } });
  // Miniflare turns away a foreign Origin sent from outside, so this puts it on within the runtime. It also makes the
  // calls to objects, because one made from outside keeps its session open, and an object with a session is never evicted.
  const door = `export default { async fetch(request, env) {
    if (new URL(request.url).pathname === "/test-call") {
      const { binding, name, method, args } = await request.json();
      return Response.json({ result: await env[binding].getByName(name)[method](...args) });
    }
    const headers = new Headers(request.headers);
    const [target, origin] = ["X-Test-Worker", "X-Test-Origin"].map((name) => { const value = headers.get(name); headers.delete(name); return value; });
    if (origin !== null) headers.set("Origin", origin);
    return env[target].fetch(new Request(request, { headers }));
  } }`;
  const names = [NAME, "unset", "weak"];
  const runtime = new Miniflare({ cf: false, workers: [
    { config: {
      compatibilityDate: "2026-12-01", name: "door", manifest: { mainModule: "door.js", modules: { "door.js": { type: "esm", contents: door } } },
      env: {
        ...Object.fromEntries(names.map((name) => [name, { type: "worker" as const, worker: name }])),
        ...Object.fromEntries(Object.entries(classes).map(([binding, exportName]) => [binding, { type: "durable-object" as const, worker: NAME, exportName }])),
      },
    } },
    rooms(NAME, SECRET), rooms("unset"), rooms("weak", "short"),
  ] });
  await runtime.ready;

  const object = <T, Names extends keyof T>(binding: keyof typeof classes, name: string) => new Proxy({} as Calls<T, Names>, {
    get: (_, method) => async (...args: unknown[]) => {
      const response = await runtime.dispatchFetch("https://door.test/test-call", { method: "POST", body: JSON.stringify({ binding, name, method, args }) });
      return response.ok ? (await response.json() as Json).result : undefined;
    },
  });

  const send = (path: string, init: Json = {}, worker = NAME) => {
    const { Origin: origin, ...headers } = init.headers ?? {};
    return runtime.dispatchFetch(`https://arcade-rooms.test${path}`, {
      ...init, headers: { ...headers, "X-Test-Worker": worker, ...(origin === undefined ? {} : { "X-Test-Origin": origin }) },
    } as never);
  };

  async function open(path: string, headers: Json = { Origin: PLAY }) {
    const response = await send(path, { headers: { Upgrade: "websocket", ...headers } });
    expect(response.status).toBe(101);
    return new Socket(response.webSocket!, path.includes("/stream"));
  }

  return {
    api: api.state, send, open,
    hub: () => object<ArcadeRoomHubDO, "setLimits" | "setDelivery" | "setPunctual" | "instance" | "keys" | "crash" | "breakPuts" | "writes">("ROOMS", "hub"),
    index: () => object<CoopIndexDO, "setLimits" | "report" | "claim" | "release">("COOP_INDEX", "index"),
    coopRoom: (code: string) => object<CoopRoomDO, "setLimits" | "size" | "getAlarm" | "breakClose" | "ring" | "seatAll">("COOP", `coop:${code}`),
    /** Hibernates the hub. An eviction asked for while the object still works never ends, so this lets it finish. */
    hibernate: async () => { await sleep(300); await runtime.unsafeEvictDurableObject(NAME, "ArcadeRoomHubDO", { name: "hub", webSockets: "hibernate" }); },
    evictCoop: (code: string) => runtime.unsafeEvictDurableObject(NAME, "CoopRoomDO", { name: `coop:${code}`, webSockets: "hibernate" }),
    stop: async () => { api.stop(); await runtime.dispose(); },
  };
}

export function framed(message: unknown) {
  const body = Buffer.from(typeof message === "string" ? message : JSON.stringify(message));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

export const sleep = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** A text or stream client. A stream must carry exactly one whole frame in each message. */
export class Socket {
  closed: { code: number; reason: string } | null = null;
  private readonly queue: Json[] = [];
  private wake = () => {};

  constructor(readonly raw: any, readonly stream: boolean) {
    raw.addEventListener("message", ({ data }: { data: string | ArrayBuffer }) => {
      if (stream) {
        const bytes = Buffer.from(data as ArrayBuffer);
        if (bytes.readUInt32BE(0) !== bytes.length - 4) throw new Error("Not one frame");
        this.queue.push(JSON.parse(bytes.subarray(4).toString()));
      } else this.queue.push(JSON.parse(data as string));
      this.wake();
    });
    raw.addEventListener("close", ({ code, reason }: { code: number; reason: string }) => { this.closed = { code, reason }; this.wake(); });
    raw.accept();
  }

  send(message: unknown) { this.raw.send(this.stream ? framed(message) : typeof message === "string" ? message : JSON.stringify(message)); }

  bytes(data: Uint8Array) { this.raw.send(data); }

  close() { this.raw.close(1000, ""); }

  /** For cleaning up after a test, whatever state it left this in. */
  discard() { try { this.close(); } catch { /* It closed already. */ } }

  async next(timeout = 4000): Promise<Json> {
    const deadline = Date.now() + timeout;
    while (!this.queue.length) {
      if (this.closed) throw new Error(`Closed with ${this.closed.code}`);
      if (Date.now() > deadline) throw new Error("Nothing came");
      await Promise.race([new Promise<void>((resolve) => { this.wake = resolve; }), sleep(deadline - Date.now() + 1)]);
    }
    return this.queue.shift()!;
  }

  /** The next message of this type. Only state broadcasts, and what `also` names, may come before it. */
  async until(kind: string, ...also: string[]): Promise<Json> {
    for (;;) {
      const message = await this.next();
      if (message.t === kind) return message;
      if (message.t !== "room.state" && !also.includes(message.t)) throw new Error(`Wanted ${kind}, got ${JSON.stringify(message)}`);
    }
  }

  async reply(id: string): Promise<Json> {
    for (;;) {
      const message = await this.next();
      if (message.id === id) return message;
    }
  }

  /** Nothing else is waiting: the pong must come next, after any state broadcasts. */
  async quiet() {
    this.send({ t: "ping" });
    await this.until("pong");
  }

  /** For a client that has sent something. The local runtime gives a silent one its close frame but never ends the connection. */
  async closes(code: number) {
    const deadline = Date.now() + 5000;
    while (!this.closed && Date.now() < deadline) await Promise.race([new Promise<void>((resolve) => { this.wake = resolve; }), sleep(50)]);
    expect(this.closed?.code).toBe(code);
    if (this.stream) expect(this.queue.at(-1)).toMatchObject({ t: "close", code });
  }
}
