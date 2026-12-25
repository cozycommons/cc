import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { decodeSpeechFrame, encodeSpeechFrame, SPEECH_FRAME_MAX_BYTES, type AsrScore, type SpeechTarget } from "../src/contracts/speech";
import { agentIsLive, STALE_PING_MS } from "../src/routes/speech";
import { bundleWorker, sproutWorker } from "./runtime";

const KEY = "test-speech-key";
const BASE = "https://sprout.cozycommons.dev";
const SCORE = "/api/sprout/speech/score";
const user = (n: number) => `10000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;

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
    runtime = new Miniflare({ cf: false, workers: [sproutWorker(worker, { SPROUT_SPEECH_KEY: KEY })] });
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

  async function post(body: Uint8Array<ArrayBuffer>, userId: string | null = user(1)) {
    const response = await runtime.dispatchFetch(`${BASE}${SCORE}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", ...(userId ? { "X-Commons-App-User": userId } : {}) },
      body,
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown>, headers: response.headers };
  }

  test("the agent route does not exist until the secret is set", async () => {
    const response = await locked.dispatchFetch(`${BASE}/api/speech/agent`, {
      headers: { Upgrade: "websocket", "X-Sprout-Speech-Key": "" },
    });
    expect(response.status).toBe(404);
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
    expect((await post(new Uint8Array(SPEECH_FRAME_MAX_BYTES + 2), user(8))).status).toBe(413);
    for (const bad of [
      new Uint8Array(0),
      new Uint8Array(3),
      frame.slice(0, frame.length - 1),
      frame.slice(0, frame.length - 10),
      Uint8Array.from([255, 255, 255, 255, 1, 2]),
      Uint8Array.from([2, 0, 0, 0, 123, 125, 0, 0]),
    ]) {
      expect((await post(bad, user(8))).status).toBe(422);
    }
    expect(frames).toBe(0);
  });
});
