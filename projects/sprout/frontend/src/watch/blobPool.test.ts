import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { BlobPool, POOL_LIMIT } from "./blobPool";

const flush = () => new Promise((resolve) => setTimeout(resolve));
let live: Set<string>;
let peak: number;

beforeEach(() => {
  live = new Set();
  peak = 0;
  let next = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
    const url = `blob:${(next += 1)}`;
    live.add(url);
    peak = Math.max(peak, live.size);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
    expect(live.delete(url), `${url} revoked twice`).toBe(true);
  });
});

afterEach(() => vi.restoreAllMocks());

test("holds at most four blobs across a long swipe and revokes every evicted URL", async () => {
  const pool = new BlobPool(async () => new Blob(["x"]), () => undefined);
  const paths = Array.from({ length: 20 }, (_, index) => `clip-${index}`);
  for (let index = 0; index < paths.length; index += 1) {
    pool.want([index, index + 1, index + 2, index - 1].flatMap((at) => paths[at] ?? []));
    await flush();
    expect(pool.size).toBeLessThanOrEqual(POOL_LIMIT);
    expect(pool.url(paths[index])).toBeTruthy();
    expect(live.size).toBe(pool.size);
  }
  expect(peak).toBe(POOL_LIMIT);
  pool.want(paths);
  await flush();
  expect(live.size).toBe(POOL_LIMIT);
  pool.want([]);
  expect(live.size).toBe(0);
});

test("loads the current clip before its neighbours and aborts evicted downloads", async () => {
  const started: string[] = [];
  const pending = new Map<string, { signal: AbortSignal; finish: (blob: Blob) => void }>();
  const pool = new BlobPool((path, signal) => {
    started.push(path);
    return new Promise((finish) => pending.set(path, { signal, finish }));
  }, () => undefined);

  pool.want(["a", "b", "c"]);
  expect(started).toEqual(["a"]);
  pending.get("a")?.finish(new Blob(["a"]));
  await flush();
  expect(started).toEqual(["a", "b", "c"]);

  pool.want(["z"]);
  expect(pending.get("b")?.signal.aborted).toBe(true);
  pending.get("b")?.finish(new Blob(["b"]));
  await flush();
  expect(pool.url("b")).toBeUndefined();
  expect(live.size).toBe(0);
});

test("a failed download can be retried", async () => {
  let fail = true;
  const pool = new BlobPool(async () => {
    if (fail) throw new Error("offline");
    return new Blob(["x"]);
  }, () => undefined);
  pool.want(["a"]);
  await flush();
  expect(pool.failed("a")).toBe(true);
  fail = false;
  pool.retry("a");
  await flush();
  expect(pool.url("a")).toBeTruthy();
});
