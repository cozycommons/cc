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
  expect(fetch).toHaveBeenCalledWith("/api/version", { cache: "no-store" });
  expect(sent()).toEqual([{ type: "assets.check", version: "b2" }]);
  await seconds(60);
  expect(sent()).toHaveLength(1);
  receive({ type: "assets.ready", version: "b2" });
  await seconds(3);
  expect(applied()[0]).toEqual({ type: "assets.apply", version: "b2" });
});

test("a tap, open work, playing sound or another tab holds the reload back", async () => {
  let safe = false;
  const { receive, applied } = start(() => safe);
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
  for (const version of ["b2", ""]) receive({ type: "assets.ready", version });
  await seconds(30);
  expect(applied()).toHaveLength(0);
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
