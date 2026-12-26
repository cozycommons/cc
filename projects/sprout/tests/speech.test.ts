import { ReadableStream as NodeReadableStream } from "node:stream/web";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { decodeSpeechFrame, encodeSpeechFrame, SPEECH_FRAME_MAX_BYTES, type AsrScore, type SpeechTarget } from "../src/contracts/speech";
import { agentIsLive, speechRoutes, STALE_PING_MS } from "../src/routes/speech";
import { bundleWorker, fingerprint, sproutWorker } from "./runtime";

const KEY = "test-speech-key";
const BASE = "https://sprout.cozycommons.dev";
const DRIVER = "https://driver.test";
const SCORE = "/api/sprout/speech/score";
const user = (n: number) => `10000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;

const EDGE_SCRIPT = `
export default {
  fetch(request, env) {
    return env.SPROUT_WORKER.fetch(new Request(request, { headers: new Headers(request.headers), redirect: "manual" }));
  },
};
`;

const ABORT_DRIVER_SCRIPT = `
import { DurableObject } from "cloudflare:workers";

export class AbortDriverDO extends DurableObject {
  controllers = new Map();

  async fetch(request) {
    const url = new URL(request.url);
    const id = url.searchParams.get("id") ?? "default";
    if (url.pathname === "/run" || url.pathname === "/run-direct") {
      const controller = new AbortController();
      this.controllers.set(id, controller);
      const body = await request.arrayBuffer();
      const headers = new Headers(request.headers);
      try {
        const res =
          url.pathname === "/run"
            ? await this.env.EDGE.fetch(new Request("${BASE}${SCORE}", { method: "POST", headers, body, signal: controller.signal }))
            : await this.env.SPEECH.getByName("mini").fetch(new Request("https://speech/score", { method: "POST", headers, body, signal: controller.signal }));
        return Response.json({ ok: true, status: res.status });
      } catch (err) {
        return Response.json({ ok: false, name: err?.name ?? "Error" });
      } finally {
        this.controllers.delete(id);
      }
    }
    if (url.pathname === "/abort") {
      const controller = this.controllers.get(id);
      if (!controller) return Response.json({ aborted: false }, { status: 404 });
      controller.abort();
      return Response.json({ aborted: true });
    }
    if (url.pathname === "/pre-aborted-direct") {
      const body = await request.arrayBuffer();
      const headers = new Headers(request.headers);
      try {
        const res = await this.env.SPEECH.getByName("mini").fetch(
          new Request("https://speech/score", { method: "POST", headers, body, signal: AbortSignal.abort() }),
        );
        return Response.json({ status: res.status });
      } catch (err) {
        return Response.json({ aborted: true, name: err?.name ?? "Error" });
      }
    }
    return new Response("Not Found", { status: 404 });
  }
}

export default {
  fetch(request, env) {
    return env.DRIVER.getByName("singleton").fetch(request);
  },
};
`;

type Socket = NonNullable<Awaited<ReturnType<Miniflare["dispatchFetch"]>>["webSocket"]>;

function targetFor(turnId: string): SpeechTarget {
  return {
    turnId,
    lane: "cantonese",
    text: "買",
    syllables: [{ char: "買", reading: "maai5", tone: 5, asrOk: true }],
    strictness: "normal",
    heritageTolerance: false,
    sampleRate: 16000,
  };
}

const frameFor = (turnId: string) => encodeSpeechFrame(targetFor(turnId), Int16Array.from([0, 1, -1, 32767, -32768]));

function scoreFor(turnId: string): AsrScore {
  return {
    turnId,
    heard: "賣",
    syllables: [{ index: 0, match: "tone", heardChar: "賣", heardReading: "maai6", homophone: false, startMs: 0, endMs: null }],
    latencyMs: 80,
  };
}

test("an agent that goes silent stops counting as online, even if it never pinged", () => {
  const connected = 1_700_000_000_000;
  const last = new Date(connected + STALE_PING_MS);
  expect(agentIsLive(connected, null, connected + STALE_PING_MS - 1)).toBe(true);
  expect(agentIsLive(connected, null, connected + STALE_PING_MS)).toBe(false);
  expect(agentIsLive(connected, last, connected + STALE_PING_MS)).toBe(true);
  expect(agentIsLive(connected, last, last.getTime() + STALE_PING_MS)).toBe(false);
});

describe("speech broker", () => {
  let runtime: Miniflare;
  let locked: Miniflare;
  let agent: Socket | null = null;

  beforeAll(async () => {
    const worker = await bundleWorker("src/worker.ts");
    runtime = new Miniflare({
      cf: false,
      workers: [
        sproutWorker(worker, { SPROUT_SPEECH_KEY_SHA256: fingerprint(KEY) }),
        {
          config: {
            name: "edge",
            compatibilityDate: "2026-12-01",
            manifest: { mainModule: "edge.js", modules: { "edge.js": { type: "esm", contents: EDGE_SCRIPT } } },
            env: { SPROUT_WORKER: { type: "worker", worker: "sprout" } },
          },
        },
        {
          config: {
            name: "abort-driver",
            compatibilityDate: "2026-12-01",
            manifest: { mainModule: "driver.js", modules: { "driver.js": { type: "esm", contents: ABORT_DRIVER_SCRIPT } } },
            env: {
              DRIVER: { type: "durable-object", worker: "abort-driver", exportName: "AbortDriverDO" },
              EDGE: { type: "worker", worker: "edge" },
              SPEECH: { type: "durable-object", worker: "sprout", exportName: "SpeechBrokerDO" },
            },
            exports: {
              AbortDriverDO: { type: "durable-object", storage: "sqlite" },
            },
          },
        },
      ],
    });
    locked = new Miniflare({ cf: false, workers: [sproutWorker(worker, {})] });
    await Promise.all([runtime.ready, locked.ready]);
  }, 30_000);

  afterEach(async () => {
    if (agent?.readyState === WebSocket.OPEN) agent.close(1000);
    agent = null;
    await expect.poll(online).toBe(false);
  });

  afterAll(async () => {
    await Promise.all([runtime?.dispose(), locked?.dispose()]);
  });

  async function online(): Promise<boolean> {
    const response = await runtime.dispatchFetch(`${BASE}/api/sprout/speech/status`, {
      headers: { "X-Commons-App-User": user(1) },
    });
    return ((await response.json()) as { online: boolean }).online;
  }

  async function connect(onFrame: (socket: Socket, frame: Uint8Array) => void): Promise<Socket> {
    const { webSocket } = await runtime.dispatchFetch(`${BASE}/api/speech/agent`, {
      headers: { Upgrade: "websocket", "X-Sprout-Speech-Key": KEY },
    });
    if (!webSocket) throw new Error("No WebSocket");
    webSocket.accept();
    webSocket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") onFrame(webSocket, new Uint8Array(event.data));
    });
    agent = webSocket;
    return webSocket;
  }

  const answer = (socket: Socket, frame: Uint8Array) =>
    socket.send(JSON.stringify(scoreFor(decodeSpeechFrame(frame).target.turnId)));

  type DispatchInit = NonNullable<Parameters<Miniflare["dispatchFetch"]>[1]>;

  async function post(
    body: DispatchInit["body"],
    userId: string | null = user(1),
    extraHeaders: Record<string, string> = {},
    signal?: AbortSignal,
  ) {
    const response = await runtime.dispatchFetch(`${BASE}${SCORE}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        ...(userId ? { "X-Commons-App-User": userId } : {}),
        ...extraHeaders,
      },
      body,
      ...(body instanceof ReadableStream ? { duplex: "half" as const } : {}),
      signal,
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown>, headers: response.headers };
  }

  test("the agent route fails closed when the key or its fingerprint is missing, wrong or not upgraded", async () => {
    for (const headers of [
      { Upgrade: "websocket" },
      { Upgrade: "websocket", "X-Sprout-Speech-Key": "" },
      { Upgrade: "websocket", "X-Sprout-Speech-Key": KEY },
    ]) {
      const response = await locked.dispatchFetch(`${BASE}/api/speech/agent`, { headers });
      expect(response.status).toBe(404);
    }

    for (const badKey of [undefined, "", `${KEY.slice(0, -1)}X`, `${KEY}x`, KEY.slice(0, -1), "wrong-key", fingerprint(KEY)]) {
      const headers: Record<string, string> = { Upgrade: "websocket" };
      if (badKey !== undefined) headers["X-Sprout-Speech-Key"] = badKey;
      const response = await runtime.dispatchFetch(`${BASE}/api/speech/agent`, { headers });
      expect(response.status).toBe(404);
    }

    const plain = await runtime.dispatchFetch(`${BASE}/api/speech/agent`, {
      headers: { "X-Sprout-Speech-Key": KEY },
    });
    expect(plain.status).toBe(426);
  });

  test("forwards the frame byte for byte and returns the score", async () => {
    let received: Uint8Array | null = null;
    await connect((socket, frame) => {
      received = frame;
      answer(socket, frame);
    });
    expect(await online()).toBe(true);
    const turnId = crypto.randomUUID();
    const frame = frameFor(turnId);
    const response = await post(frame);
    expect(response).toMatchObject({ status: 200, body: scoreFor(turnId) });
    expect(received).toEqual(frame);
  });

  test("wakes the agent when a learner is about to speak", async () => {
    const heard: unknown[] = [];
    const socket = await connect(answer);
    socket.addEventListener("message", (event) => heard.push(event.data));
    expect(await online()).toBe(true);
    await expect.poll(() => heard).toEqual(["wake"]);
  });

  test("answers coach_offline with no agent, and when the agent leaves mid-turn", async () => {
    expect(await post(frameFor(crypto.randomUUID()))).toMatchObject({ status: 503, body: { detail: "coach_offline" } });
    await connect((socket) => socket.close(1001));
    expect(await post(frameFor(crypto.randomUUID()))).toMatchObject({ status: 503, body: { detail: "coach_offline" } });
  });

  test("a newer agent takes over and the old agent's turn ends at once", async () => {
    let arrived = () => {};
    const waiting = new Promise<void>((resolve) => { arrived = resolve; });
    await connect(arrived);
    const stranded = post(frameFor(crypto.randomUUID()));
    await waiting;
    await connect(answer);
    expect(await stranded).toMatchObject({ status: 503, body: { detail: "coach_offline" } });
    expect((await post(frameFor(crypto.randomUUID()))).status).toBe(200);
  });

  test("allows one turn in flight per user and does not block other users", async () => {
    let release = () => {};
    let arrived = () => {};
    const waiting = new Promise<void>((resolve) => { arrived = resolve; });
    let held = false;
    await connect((socket, frame) => {
      if (held) return answer(socket, frame);
      held = true;
      release = () => answer(socket, frame);
      arrived();
    });
    const turnId = crypto.randomUUID();
    const first = post(frameFor(turnId), user(2));
    await waiting;
    expect(await post(frameFor(crypto.randomUUID()), user(2))).toMatchObject({ status: 429, body: { detail: "coach_busy" } });
    expect(await post(frameFor(turnId), user(3))).toMatchObject({ status: 429, body: { detail: "coach_busy" } });
    expect((await post(frameFor(crypto.randomUUID()), user(3))).status).toBe(200);
    release();
    expect((await first).status).toBe(200);
  });

  test("times out after 6 seconds, ignores the late answer and frees the user", async () => {
    let late = () => {};
    let slow = true;
    await connect((socket, frame) => {
      if (!slow) return answer(socket, frame);
      late = () => answer(socket, frame);
    });
    const startedAt = Date.now();
    expect(await post(frameFor(crypto.randomUUID()), user(4))).toMatchObject({ status: 504, body: { detail: "coach_timeout" } });
    expect(Date.now() - startedAt).toBeGreaterThan(5_800);
    expect(Date.now() - startedAt).toBeLessThan(8_000);
    slow = false;
    late();
    const turnId = crypto.randomUUID();
    expect(await post(frameFor(turnId), user(4))).toMatchObject({ status: 200, body: { turnId } });
  }, 15_000);

  test("limits each user to 20 turns a minute", async () => {
    await connect(answer);
    for (let turn = 0; turn < 20; turn += 1) {
      expect((await post(frameFor(crypto.randomUUID()), user(5))).status).toBe(200);
    }
    const refused = await post(frameFor(crypto.randomUUID()), user(5));
    expect(refused).toMatchObject({ status: 429, body: { detail: "rate_limited" } });
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await post(frameFor(crypto.randomUUID()), user(6))).status).toBe(200);
  });

  test("turns a failed or malformed answer into coach_failed", async () => {
    const replies = [
      (turnId: string) => ({ turnId, error: "scoring_failed" }),
      (turnId: string) => ({ turnId, heard: "" }),
      (turnId: string) => ({ ...scoreFor(turnId), syllables: [] }),
      (turnId: string) => ({ ...scoreFor(turnId), syllables: [{ ...scoreFor(turnId).syllables[0], index: 1 }] }),
    ];
    await connect((socket, frame) => {
      const reply = replies.shift();
      socket.send("not json");
      socket.send(JSON.stringify(reply?.(decodeSpeechFrame(frame).target.turnId)));
    });
    while (replies.length > 0) {
      expect(await post(frameFor(crypto.randomUUID()), user(7))).toMatchObject({ status: 502, body: { detail: "coach_failed" } });
    }
  });

  test("rejects signed-out users and invalid frames before they reach the agent", async () => {
    let frames = 0;
    await connect(() => { frames += 1; });
    const frame = frameFor(crypto.randomUUID());
    expect((await post(frame, null)).status).toBe(401);
    expect((await post(new Uint8Array(SPEECH_FRAME_MAX_BYTES + 1), user(8))).status).toBe(413);
    expect((await post(new Uint8Array(SPEECH_FRAME_MAX_BYTES + 2), user(8))).status).toBe(413);
    await expect(
      speechRoutes({
        request: new Request(`${BASE}${SCORE}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(SPEECH_FRAME_MAX_BYTES + 1),
          },
          body: frame,
        }),
        url: new URL(`${BASE}${SCORE}`),
        path: SCORE,
        method: "POST",
        userId: user(8),
        storage: {} as never,
        services: { speech: { getByName: () => ({ fetch: async () => new Response() }) } },
        now: Date.now,
      }),
    ).rejects.toMatchObject({ status: 413 });

    const streamingOversize = new NodeReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(250_000));
        controller.enqueue(new Uint8Array(200_000));
        controller.close();
      },
    });
    expect((await post(streamingOversize, user(8))).status).toBe(413);

    const headerLen = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0, true);
    const headerOnly = frame.slice(0, 4 + headerLen);
    const highBitLen = new Uint8Array(16);
    new DataView(highBitLen.buffer).setUint32(0, 0x80000000, true);
    const zeroLen = new Uint8Array(16);
    new DataView(zeroLen.buffer).setUint32(0, 0, true);
    const offByOneLen = new Uint8Array(frame.length);
    offByOneLen.set(frame);
    new DataView(offByOneLen.buffer).setUint32(0, frame.length - 3, true);
    const truncatedJsonLen = new Uint8Array(frame.length);
    truncatedJsonLen.set(frame);
    new DataView(truncatedJsonLen.buffer).setUint32(0, headerLen - 5, true);
    const trailingGarbageLen = new Uint8Array(frame.length);
    trailingGarbageLen.set(frame);
    new DataView(trailingGarbageLen.buffer).setUint32(0, headerLen + 2, true);

    const badUtf8Header = Uint8Array.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d]);
    const badUtf8Frame = new Uint8Array(4 + badUtf8Header.length + 4);
    new DataView(badUtf8Frame.buffer).setUint32(0, badUtf8Header.length, true);
    badUtf8Frame.set(badUtf8Header, 4);

    const badSampleRateHeader = new TextEncoder().encode(
      JSON.stringify({ ...targetFor(crypto.randomUUID()), sampleRate: 44100 }),
    );
    const badSampleRateFrame = new Uint8Array(4 + badSampleRateHeader.length + 4);
    new DataView(badSampleRateFrame.buffer).setUint32(0, badSampleRateHeader.length, true);
    badSampleRateFrame.set(badSampleRateHeader, 4);

    for (const bad of [
      new Uint8Array(0),
      new Uint8Array(3),
      frame.slice(0, frame.length - 1),
      frame.slice(0, frame.length - 10),
      headerOnly,
      zeroLen,
      highBitLen,
      offByOneLen,
      truncatedJsonLen,
      trailingGarbageLen,
      badUtf8Frame,
      badSampleRateFrame,
      Uint8Array.from([255, 255, 255, 255, 1, 2]),
      Uint8Array.from([2, 0, 0, 0, 123, 125, 0, 0]),
    ]) {
      expect((await post(bad, user(8))).status).toBe(422);
    }
    expect(frames).toBe(0);
  });

  test("accepts minimum 1-sample and exact 400 KB boundary frames byte-for-byte", async () => {
    const seen: Uint8Array[] = [];
    await connect((socket, frame) => {
      seen.push(frame);
      answer(socket, frame);
    });

    const minTurn = crypto.randomUUID();
    const minFrame = encodeSpeechFrame(targetFor(minTurn), Int16Array.from([-32768]));
    expect((await post(minFrame, user(9))).status).toBe(200);
    expect(decodeSpeechFrame(seen[0]).pcm).toEqual(Int16Array.from([-32768]));

    const maxTurn = crypto.randomUUID();
    const target = targetFor(maxTurn);
    const headerBytes = new TextEncoder().encode(JSON.stringify(target)).length;
    const maxAudioBytes = SPEECH_FRAME_MAX_BYTES - 4 - headerBytes;
    const alignedSamples = Math.floor(maxAudioBytes / 2);
    const maxPcm = new Int16Array(alignedSamples);
    maxPcm[0] = -32768;
    maxPcm[1] = 32767;
    maxPcm[alignedSamples - 1] = -12345;
    const maxFrame = encodeSpeechFrame(target, maxPcm);
    expect(maxFrame.length).toBeGreaterThanOrEqual(SPEECH_FRAME_MAX_BYTES - 1);
    expect(maxFrame.length).toBeLessThanOrEqual(SPEECH_FRAME_MAX_BYTES);
    expect((await post(maxFrame, user(9))).status).toBe(200);
    expect(seen[1]).toEqual(maxFrame);
  });

  test("releases the user's slot immediately on mid-flight abort and drops any late reply", async () => {
    let sendLate = () => {};
    let arrived = () => {};
    const firstArrived = new Promise<void>((resolve) => { arrived = resolve; });
    let holdFirst = true;
    await connect((socket, frame) => {
      if (holdFirst) {
        holdFirst = false;
        sendLate = () => answer(socket, frame);
        arrived();
        return;
      }
      answer(socket, frame);
    });

    const driver = await runtime.getWorker("abort-driver");
    const abortedTurn = crypto.randomUUID();
    const startedAt = Date.now();
    const inFlight = driver.fetch(`${DRIVER}/run?id=e2e`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-Commons-App-User": user(10) },
      body: frameFor(abortedTurn),
    });
    await firstArrived;

    const abortRes = await driver.fetch(`${DRIVER}/abort?id=e2e`, { method: "POST" });
    expect(abortRes.status).toBe(200);
    expect((await inFlight).status).toBe(200);
    expect(Date.now() - startedAt).toBeLessThan(1_500);

    // The slot is immediately available for the same user without waiting 6 s.
    const nextTurn = crypto.randomUUID();
    const immediate = await post(frameFor(nextTurn), user(10));
    expect(immediate).toMatchObject({ status: 200, body: { turnId: nextTurn } });

    // A late reply for the aborted turn is dropped cleanly and does not disrupt future turns.
    sendLate();
    const followUpTurn = crypto.randomUUID();
    const followUp = await post(frameFor(followUpTurn), user(10));
    expect(followUp).toMatchObject({ status: 200, body: { turnId: followUpTurn } });
  });

  test("releases the slot directly in SpeechBrokerDO on request.signal abort", async () => {
    let sendLate = () => {};
    let arrived = () => {};
    const firstArrived = new Promise<void>((resolve) => { arrived = resolve; });
    let holdFirst = true;
    await connect((socket, frame) => {
      if (holdFirst) {
        holdFirst = false;
        sendLate = () => answer(socket, frame);
        arrived();
        return;
      }
      answer(socket, frame);
    });

    const driver = await runtime.getWorker("abort-driver");
    const firstTurn = crypto.randomUUID();
    const inFlight = driver.fetch(`${DRIVER}/run-direct?id=direct`, {
      method: "POST",
      headers: { "X-Sprout-User": user(11), "X-Sprout-Turn": firstTurn },
      body: frameFor(firstTurn),
    });
    await firstArrived;

    // Pre-aborted requests do not occupy a slot or reach the agent.
    const preAbortedTurn = crypto.randomUUID();
    const preAborted = await driver.fetch(`${DRIVER}/pre-aborted-direct`, {
      method: "POST",
      headers: { "X-Sprout-User": user(12), "X-Sprout-Turn": preAbortedTurn },
      body: frameFor(preAbortedTurn),
    });
    expect(preAborted.status).toBe(200);
    const preAbortedBody = (await preAborted.json()) as { status?: number; aborted?: boolean };
    expect(preAbortedBody.aborted === true || preAbortedBody.status === 499).toBe(true);

    // Aborting user(11)'s signal directly on SpeechBrokerDO frees their slot immediately.
    const abortStart = Date.now();
    const abortRes = await driver.fetch(`${DRIVER}/abort?id=direct`, { method: "POST" });
    expect(abortRes.status).toBe(200);
    expect((await inFlight).status).toBe(200);
    expect(Date.now() - abortStart).toBeLessThan(1_500);

    const retryTurn = crypto.randomUUID();
    const retry = await post(frameFor(retryTurn), user(11));
    expect(retry).toMatchObject({ status: 200, body: { turnId: retryTurn } });
    sendLate();
  });

  test("serves concurrent distinct users in parallel without cross-user interference", async () => {
    const pending: (() => void)[] = [];
    let allArrived = () => {};
    const ready = new Promise<void>((resolve) => { allArrived = resolve; });
    await connect((socket, frame) => {
      pending.push(() => answer(socket, frame));
      if (pending.length === 5) allArrived();
    });

    const users = [21, 22, 23, 24, 25];
    const turns = users.map(() => crypto.randomUUID());
    const requests = users.map((id, i) => post(frameFor(turns[i]), user(id)));
    await ready;

    // While all 5 users are in flight, a second turn from one of them is coach_busy.
    expect(await post(frameFor(crypto.randomUUID()), user(21))).toMatchObject({
      status: 429,
      body: { detail: "coach_busy" },
    });

    // Answer in reverse order to verify per-turn correlation.
    for (const finish of pending.reverse()) finish();
    const results = await Promise.all(requests);
    results.forEach((res, i) => {
      expect(res).toMatchObject({ status: 200, body: { turnId: turns[i] } });
    });
  });
});
