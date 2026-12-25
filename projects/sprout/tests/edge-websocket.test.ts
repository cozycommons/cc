import { Miniflare, Response as MiniflareResponse } from "miniflare";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SPEECH_FRAME_MAX_BYTES } from "../src/contracts/speech";
import { bundleWorker, fingerprint, sproutWorker } from "./runtime";

const KEY = "test-speech-key";
const SPROUT = "https://sprout.cozycommons.dev";
const ECHO = "https://ping.cozycommons.dev";
const AGENT = `${SPROUT}/api/speech/agent`;
const USER = "10000000-0000-4000-8000-00000000000a";

type Socket = NonNullable<Awaited<ReturnType<Miniflare["dispatchFetch"]>>["webSocket"]>;

function nextMessage(socket: Socket): Promise<string | ArrayBuffer | Uint8Array> {
  return new Promise((resolve) => socket.addEventListener("message", (event) => resolve(event.data), { once: true }));
}

describe("WebSocket 101 through infra/apps/edge", () => {
  let runtime: Miniflare;
  const decisions: { host: string; path: string; upgrade: string | null }[] = [];

  beforeAll(async () => {
    const [edge, sprout, echo] = await Promise.all([
      bundleWorker("../../infra/apps/edge/src/index.ts"),
      bundleWorker("src/worker.ts"),
      bundleWorker("tests/fixtures/echo-worker.ts"),
    ]);
    const plain = (name: string, contents: string) => ({
      name,
      compatibilityDate: "2026-12-01",
      manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm" as const, contents } } },
    });
    runtime = new Miniflare({
      cf: false,
      workers: [
        {
          config: {
            ...plain("cc-app-edge", edge),
            env: {
              APPS_DOMAIN: { type: "text", value: "cozycommons.dev" },
              APPS_MANAGER_URL: { type: "text", value: "https://apps.cozycommons.dev" },
              APPS_EDGE_AUTH_SECRET: { type: "text", value: "test-edge-secret" },
              SPROUT: { type: "worker", worker: "sprout" },
              PING: { type: "worker", worker: "echo" },
            },
          },
          dev: {
            outboundService: {
              type: "fetcher",
              handler: async (request) => {
                decisions.push((await request.json()) as (typeof decisions)[number]);
                return MiniflareResponse.json({ action: "allow", role: "public", user_id: null, public_route: true });
              },
            },
          },
        },
        sproutWorker(sprout, { SPROUT_SPEECH_KEY_SHA256: fingerprint(KEY) }),
        { config: plain("echo", echo) },
      ],
    });
    await runtime.ready;
  }, 30_000);

  afterAll(async () => {
    await runtime?.dispose();
  });

  const upgrade = (url: string, headers: Record<string, string> = {}) =>
    runtime.dispatchFetch(url, { headers: { Upgrade: "websocket", ...headers } });

  async function coachOnline(): Promise<boolean> {
    const { SPROUT: users } = (await runtime.getBindings("sprout")) as {
      SPROUT: DurableObjectNamespace;
    };
    const response = await users
      .getByName(`user:${USER}`)
      .fetch("https://sprout.test/api/sprout/speech/status", { headers: { "X-Commons-App-User": USER } });
    return ((await response.json()) as { online: boolean }).online;
  }

  test("upgrades with X-Sprout-Speech-Key and keeps the socket open to SpeechBrokerDO", async () => {
    expect(await coachOnline()).toBe(false);
    const response = await upgrade(AGENT, { "X-Sprout-Speech-Key": KEY });
    expect(response.status).toBe(101);
    expect(decisions.at(-1)).toMatchObject({
      host: "sprout.cozycommons.dev",
      path: "/api/speech/agent",
      upgrade: "websocket",
    });

    const socket = response.webSocket;
    if (!socket) throw new Error("The edge dropped the WebSocket");
    socket.accept();
    const reply = nextMessage(socket);
    socket.send("ping");
    expect(await reply).toBe("pong");
    expect(await coachOnline()).toBe(true);

    const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
    const replacement = await upgrade(AGENT, { "X-Sprout-Speech-Key": KEY });
    expect(replacement.status).toBe(101);
    expect(await closed).toBe(1012);
    replacement.webSocket?.accept();
    expect(await coachOnline()).toBe(true);
    replacement.webSocket?.close(1000);
  });

  test("carries a full-size binary speech frame both ways", async () => {
    const { status, webSocket: socket } = await upgrade(ECHO);
    expect(status).toBe(101);
    if (!socket) throw new Error("The edge dropped the WebSocket");
    socket.accept();
    const frame = new Uint8Array(SPEECH_FRAME_MAX_BYTES).map((_, i) => i % 251);
    const reply = nextMessage(socket);
    socket.send(frame);
    const received = await reply;
    if (typeof received === "string") throw new Error("Expected binary data");
    expect(Buffer.compare(new Uint8Array(received), frame)).toBe(0);
    socket.close(1000);
  });

  test("hides the agent route without the key and refuses a plain request", async () => {
    expect((await upgrade(AGENT)).status).toBe(404);
    expect((await upgrade(AGENT, { "X-Sprout-Speech-Key": "wrong" })).status).toBe(404);
    const plain = await runtime.dispatchFetch(AGENT, { headers: { "X-Sprout-Speech-Key": KEY } });
    expect(plain.status).toBe(426);
  });
});
