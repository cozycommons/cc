import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createNativeBridge } from "./nativeBridge";
import { nativeShell, setHidden } from "./nativeShell.fixture";
import { watchNativeUpdates } from "./nativeUpdates";

let version: () => Response;
const fetch = vi.fn(async (_path: string, _init: RequestInit) => version());
let stop = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetch);
  version = () => Response.json({ version: "b2" });
});
afterEach(() => {
  stop();
  fetch.mockClear();
  document.body.replaceChildren();
  setHidden(false);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function start(canReload = () => true, changes = {}) {
  const shell = nativeShell(changes);
  stop = watchNativeUpdates(shell.bridge, canReload);
  const applied = () => shell.sent().filter(({ type }) => type === "assets.apply");
  return { ...shell, applied };
}
const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1_000);

test("asks for a new build once, then applies it when the page is idle", async () => {
  const { sent, receive, applied } = start();
  await seconds(1);
  expect(fetch).toHaveBeenCalledWith("/api/version", expect.objectContaining({ cache: "no-store" }));
  expect(sent()).toEqual([{ type: "assets.check", version: "b2" }]);
  await seconds(60);
  expect(sent()).toHaveLength(1);
  receive({ type: "assets.ready", version: "b2" });
  await seconds(30);
  expect(applied()).toEqual([{ type: "assets.apply", version: "b2" }]);
});

test("a tap, open work, playing sound or another tab holds the reload back", async () => {
  let safe = false;
  const { receive, applied } = start(() => safe);
  await seconds(1);
  receive({ type: "assets.ready", version: "b2" });
  await seconds(20);
  safe = true;
  const player = document.createElement("audio");
  Object.defineProperty(player, "paused", { value: false });
  const field = document.createElement("textarea");
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  const bite = document.createElement("section");
  bite.className = "tb-player";
  for (const busy of [player, field, dialog, bite]) {
    document.body.appendChild(busy);
    busy.focus();
    await seconds(20);
    expect(applied()).toHaveLength(0);
    busy.remove();
  }
  window.dispatchEvent(new Event("pointerdown"));
  await seconds(8);
  expect(applied()).toHaveLength(0);
  await seconds(4);
  expect(applied().length).toBeGreaterThan(0);
});

test("a withdrawn build is not applied", async () => {
  const { receive, applied } = start();
  await seconds(1);
  for (const version of ["b2", ""]) receive({ type: "assets.ready", version });
  await seconds(30);
  expect(applied()).toHaveLength(0);
});

test.each([
  ["the same build", () => Response.json({ version: "b2" }), [{ type: "assets.apply", version: "b2" }]],
  ["a newer build", () => Response.json({ version: "c3" }), [{ type: "assets.check", version: "c3" }]],
  ["the running build", () => Response.json({ version: "a1" }), []],
  ["no build", () => new Response(null, { status: 503 }), [{ type: "assets.apply", version: "b2" }]],
])("a build that is ready before the server first names %s", async (_name, response, messages) => {
  let answer: (response: Response) => void = () => undefined;
  fetch.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
  const { sent, receive } = start();
  receive({ type: "assets.ready", version: "b2" });
  await seconds(5);
  answer(response());
  await seconds(30);
  expect(sent()).toEqual(messages);
});

test("a late answer for an older build is ignored, and the newest build is applied once each time it is ready", async () => {
  const { sent, receive, applied } = start();
  await seconds(1);
  version = () => Response.json({ version: "c3" });
  await seconds(60);
  expect(sent()).toEqual(["b2", "c3"].map((version) => ({ type: "assets.check", version })));
  for (const version of ["c3", "b2"]) receive({ type: "assets.ready", version });
  await seconds(6);
  const apply = { type: "assets.apply", version: "c3" };
  expect(applied()).toEqual([apply]);
  receive({ type: "assets.ready", version: "b2" });
  await seconds(6);
  expect(applied()).toEqual([apply]);
  receive({ type: "assets.ready", version: "c3" });
  await seconds(30);
  expect(applied()).toEqual([apply, apply]);
});

test.each([["a newer build", "c3", ["c3"]], ["a return to the running build", "a1", []]])("%s on the server replaces a ready one", async (_name, next, wanted) => {
  let safe = false;
  const { receive, applied } = start(() => safe);
  await seconds(1);
  receive({ type: "assets.ready", version: "b2" });
  version = () => Response.json({ version: next });
  await seconds(60);
  safe = true;
  await seconds(20);
  expect(applied()).toEqual([]);
  receive({ type: "assets.ready", version: next });
  await seconds(20);
  expect(applied()).toEqual(wanted.map((version) => ({ type: "assets.apply", version })));
});

test("an apply the shell did not receive is tried again", async () => {
  const { postMessage, receive, applied } = start();
  await seconds(1);
  postMessage.mockImplementationOnce(() => { throw new Error("gone"); });
  receive({ type: "assets.ready", version: "b2" });
  await seconds(30);
  expect(applied()).toHaveLength(2);
});

test("an answer that arrives after the watcher stops is dropped", async () => {
  let answer: (response: Response) => void = () => undefined;
  fetch.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
  const { sent } = start();
  stop();
  expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
  answer(Response.json({ version: "b2" }));
  await seconds(1);
  expect(sent()).toEqual([]);
});

test("an offline page does not ask the server until it is back online", async () => {
  const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  start();
  await seconds(120);
  expect(fetch).not.toHaveBeenCalled();
  onLine.mockReturnValue(true);
  window.dispatchEvent(new Event("online"));
  expect(fetch).toHaveBeenCalledTimes(1);
  onLine.mockRestore();
});

test.each([
  ["the running version", () => Response.json({ version: "a1" })],
  ["a 404", () => Response.json({ detail: "Not Found" }, { status: 404 })],
  ["a page instead of JSON", () => new Response("<!doctype html>")],
  ["a malformed answer", () => Response.json({ version: 3 })],
  ["no connection", () => { throw new TypeError("Failed to fetch"); }],
])("%s asks for nothing", async (_name, answer) => {
  version = answer;
  const { sent } = start();
  await seconds(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(sent()).toEqual([]);
});

test("a hidden page neither checks nor reloads, and checks on return", async () => {
  setHidden(true);
  const { receive, applied } = start();
  receive({ type: "assets.ready", version: "b2" });
  await seconds(120);
  expect(fetch).not.toHaveBeenCalled();
  expect(applied()).toHaveLength(0);
  setHidden(false);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("a browser, or a shell without live updates, never asks the server", async () => {
  stop = watchNativeUpdates(createNativeBridge({}), () => true);
  start(() => true, { liveUpdates: false });
  await seconds(120);
  expect(fetch).not.toHaveBeenCalled();
});
