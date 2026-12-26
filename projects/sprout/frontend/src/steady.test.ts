import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, fridgeApi, sproutApi } from "./api";
import { reloadForNewVersion, SIGNED_OUT_EVENT, steadyFetch } from "./steady";

beforeEach(() => {
  vi.useFakeTimers();
  window.sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function answers(...statuses: (number | "drop")[]) {
  const fetch = vi.fn(async () => {
    const next = statuses.length > 1 ? statuses.shift() : statuses[0];
    if (next === "drop") throw new TypeError("Failed to fetch");
    return Response.json({}, { status: next });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function settle<T>(work: Promise<T>): Promise<T> {
  work.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(5_000);
  return work;
}

test("reads recover from a dropped connection and a busy server", async () => {
  const fetch = answers("drop", 503, 200);
  expect((await settle(steadyFetch("/x"))).status).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("reads stop after three tries and never repeat a definite answer", async () => {
  const busy = answers(503);
  expect((await settle(steadyFetch("/x"))).status).toBe(503);
  expect(busy).toHaveBeenCalledTimes(3);
  const missing = answers(404);
  expect((await settle(steadyFetch("/x"))).status).toBe(404);
  expect(missing).toHaveBeenCalledTimes(1);
});

test("writes are sent once", async () => {
  const fetch = answers(503);
  expect((await settle(steadyFetch("/x", { method: "POST" }))).status).toBe(503);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("a busy server does not stop a Fridge library from opening", async () => {
  const fetch = answers(503, 200);
  await settle(fridgeApi.ticket("library"));
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("finishing a lesson survives a busy server", async () => {
  const fetch = answers(503, 200);
  await settle(sproutApi.setCourseProgress("lesson", "course", true));
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("an expired sign-in announces itself without retrying", async () => {
  const fetch = answers(401);
  const signedOut = vi.fn();
  window.addEventListener(SIGNED_OUT_EVENT, signedOut);
  await expect(settle(api("/x"))).rejects.toThrow();
  window.removeEventListener(SIGNED_OUT_EVENT, signedOut);
  expect(signedOut).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("a missing page after an update reloads once, never in a loop", () => {
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  const stale = new TypeError("Failed to fetch dynamically imported module: /assets/WordsView.js");
  expect(reloadForNewVersion(new Error("Cannot read properties of undefined"))).toBe(false);
  expect(reloadForNewVersion(stale)).toBe(true);
  expect(reloadForNewVersion(stale)).toBe(false);
  expect(reload).toHaveBeenCalledOnce();
  window.sessionStorage.clear();
  expect(reloadForNewVersion(new TypeError("'text/html' is not a valid JavaScript MIME type."))).toBe(true);
});
