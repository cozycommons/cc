import { afterEach, describe, expect, test, vi } from "vitest";
import { createNativeBridge, nativeBridge, type NativeScope, type ToNativeFields, type ToNativeType } from "./nativeBridge";
import { audioState, boot, nativeShell } from "./nativeShell.fixture";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const load = { id: "t1", url: "https://files.example/a.mp3", title: "One", artist: "Course", position: 12.5, rate: 1.25, autoplay: true };
const outgoing: [ToNativeType, Record<string, unknown>, boolean][] = [
  ["assets.check", { version: "a1" }, true],
  ["assets.apply", { version: "a1" }, true],
  ["assets.apply", {}, false],
  ["storage.set", { key: "sprout-review-v1", value: "{}" }, true],
  ["storage.set", { key: "sprout-review-v1", value: {} }, false],
  ["storage.remove", { key: "sprout-review-v1" }, true],
  ["audio.load", load, true],
  ["audio.load", { ...load, kind: "video" }, true],
  ["audio.load", { ...load, kind: "podcast" }, false],
  ["audio.load", { ...load, position: Number.NaN }, false],
  ["audio.play", {}, true],
  ["audio.pause", {}, true],
  ["audio.seek", { time: 30 }, true],
  ["audio.seek", { time: "30" }, false],
  ["audio.rate", { rate: 1.5 }, true],
  ["audio.volume", { volume: 0.5, muted: false }, true],
  ["audio.stop", {}, true],
  ["audio.download", { id: "t1", url: "https://files.example/a.mp3" }, true],
  ["audio.forget", { id: "t1" }, true],
  ["haptic", { style: "success" }, true],
  ["haptic", { style: "explode" }, false],
  ["toString" as ToNativeType, {}, false],
];

test.each(outgoing)("sends %s %o: %s", (type, fields, valid) => {
  const { bridge, sent } = nativeShell();
  expect(bridge.post(type, fields as ToNativeFields<typeof type>)).toBe(valid);
  expect(sent()).toEqual(valid ? [{ ...fields, type }] : []);
});

const incoming: [unknown, boolean][] = [
  [{ type: "assets.ready", version: "a1" }, true],
  [{ type: "assets.ready", version: "" }, true],
  [audioState, true],
  [{ ...audioState, heard: [], error: "The server could not be reached." }, true],
  [{ ...audioState, extra: 1 }, true],
  [{ ...audioState, time: undefined }, false],
  [{ ...audioState, heard: [[0]] }, false],
  [{ type: "audio.remote", command: "next" }, true],
  [{ type: "audio.remote", command: "shuffle" }, false],
  [{ type: "audio.downloads", ids: ["t1"], active: { t2: 0.4 } }, true],
  [{ type: "audio.downloads", ids: "t1", active: {} }, false],
  [{ type: "constructor" }, false],
  [{ version: "a1" }, false],
  [null, false],
];

test.each(incoming)("receives %o: %s", (message, valid) => {
  const { bridge, receive } = nativeShell();
  const heard = vi.fn();
  for (const type of ["assets.ready", "audio.state", "audio.remote", "audio.downloads"] as const) bridge.on(type, heard);
  expect(receive(message)).toBe(valid);
  expect(heard).toHaveBeenCalledTimes(valid ? 1 : 0);
});

describe("outside the shell", () => {
  const postMessage = vi.fn();
  const webkit = { messageHandlers: { sprout: { postMessage } } };
  test.each<[string, NativeScope]>([
    ["a browser", {}],
    ["another app's web view", { webkit: { messageHandlers: {} } }],
    ["a page with boot data only", { SproutNativeBoot: boot }],
    ["a handler with no boot data", { webkit }],
    ["a later contract", { webkit, SproutNativeBoot: { ...boot, version: 2 } }],
  ])("%s gets no bridge and nothing is sent", async (_name, scope) => {
    const bridge = createNativeBridge(scope);
    expect(bridge).toMatchObject({ available: false, records: null, shellVersion: null, liveUpdates: false });
    expect(bridge.haptic("success")).toBe(false);
    expect(bridge.post("audio.load", load)).toBe(false);
    expect(await bridge.checkAssets("b2", 1_000)).toBeNull();
    expect(await bridge.next("audio.state", () => true, 1_000)).toBeNull();
    expect(scope).not.toHaveProperty("SproutNative");
    expect(postMessage).not.toHaveBeenCalled();
    expect(nativeBridge.available).toBe(false);
  });
});

test("damaged boot data keeps only the usable parts", () => {
  const { bridge } = nativeShell({
    shell: 7, liveUpdates: "yes", storage: { "sprout-review-v1": "{}", "sprout-audio-v1": 3 }, downloads: ["t1", null],
    resume: { t1: { position: 4, at: 5 }, t2: { position: "4", at: 5 }, t3: null },
  });
  expect(bridge).toMatchObject({ available: true, shellVersion: "none", liveUpdates: false });
  expect(bridge.records?.keys()).toEqual(["sprout-review-v1"]);
  expect([...bridge.downloads().ids]).toEqual(["t1"]);
  expect([bridge.resume("t1"), bridge.resume("t2"), bridge.resume("t3")]).toEqual([{ position: 4, at: 5 }, null, null]);
});

test("records write through once per change and refuse keys the shell would drop", () => {
  const { bridge, sent, postMessage } = nativeShell({ storage: { "sprout-review-v1": "old" } });
  const { records } = bridge;
  expect(records?.getItem("sprout-review-v1")).toBe("old");
  expect(records?.setItem("sprout-review-v1", "new")).toBe(true);
  expect(records?.setItem("sprout-review-v1", "new")).toBe(true);
  for (const key of ["sprout-path-course", "../sprout-review-v1", "sprout-review-v2", ""]) expect(records?.setItem(key, "x")).toBe(false);
  records?.removeItem("sprout-review-v1");
  records?.removeItem("sprout-review-v1");
  expect(sent()).toEqual([
    { type: "storage.set", key: "sprout-review-v1", value: "new" },
    { type: "storage.remove", key: "sprout-review-v1" },
  ]);
  postMessage.mockImplementation(() => { throw new Error("gone"); });
  expect(records?.setItem("sprout-review-v1", "lost")).toBe(false);
  expect(records?.getItem("sprout-review-v1")).toBeNull();
});

const user = "0b8f3c52-6d1e-4c7a-9f20-5a4e1d7c9b36";
const longest = `sprout:${user}:${"a".repeat(200 - `sprout:${user}:`.length)}`;
test.each([
  [`sprout:${user}:journey-view`, true],
  [`sprout:${user}:playback-positions`, true],
  [`sprout:${user}:bites:cantonese`, true],
  [`sprout:${user}:draft:lesson_01.a`, true],
  ["sprout:local:playback-rate", true],
  [longest, true],
  [`${longest}a`, false],
  [`sprout:${user}`, false],
  [`sprout:${user}:`, false],
  [`sprout:${user.toUpperCase()}:journey-view`, false],
  [`sprout:${user}:Journey`, false],
  [`sprout:${user}:../sprout-review-v1`, false],
  [`sprout:${user}:draft:..`, false],
  [`sprout:${user}:draft:a..b`, false],
  [`sprout:${user}:draft:a/b`, false],
  [`sprout:${user}:draft:a\\b`, false],
  [`sprout:${user}:draft:%2e%2e`, false],
  [`sprout:${user}:journey view`, false],
  [`sprout:${user}:journey-view\n`, false],
  [` sprout:${user}:journey-view`, false],
  ["sprout::journey-view", false],
  ["sprout:null:journey-view", false],
  ["sprout:user:course", false],
  [`sprout:libraries:${user}`, false],
  [`other:${user}:journey-view`, false],
])("hosted key %j is kept: %s", (key, kept) => {
  const { bridge, sent } = nativeShell();
  bridge.records?.setLearner(user);
  expect(bridge.records?.setItem(key, "x")).toBe(kept);
  expect(bridge.records?.getItem(key)).toBe(kept ? "x" : null);
  expect(sent()).toEqual(kept ? [{ type: "storage.set", key, value: "x" }] : []);
});

test("one learner's records are never read by another, and leave the shell when the account changes", () => {
  const other = "7d2c9a10-3b4e-4f5a-8c6d-1e2f3a4b5c6d";
  const mine = `sprout:${user}:journey-view`;
  const theirs = `sprout:${other}:journey-view`;
  const shared = { "sprout-review-v1": "{}", "sprout:local:playback-rate": "1" };
  const { bridge: { records }, sent } = nativeShell({ storage: { [mine]: "detailed", ...shared } });
  expect(records?.getItem(mine)).toBeNull();
  records?.setLearner(user);
  expect(records?.getItem(mine)).toBe("detailed");
  expect(records?.setItem(theirs, "simple")).toBe(false);
  expect(sent()).toEqual([]);
  records?.setLearner(other);
  expect(sent()).toEqual([{ type: "storage.remove", key: mine }]);
  expect(records?.getItem(mine)).toBeNull();
  records?.setItem(theirs, "simple");
  records?.setLearner(null);
  expect(sent().at(-1)).toEqual({ type: "storage.remove", key: theirs });
  expect(records?.getItem(theirs)).toBeNull();
  expect(records?.keys()).toEqual(Object.keys(shared));
});

test("one asset check per version: repeats join it, and only its own version answers it", async () => {
  vi.useFakeTimers();
  const { bridge, sent, receive } = nativeShell();
  const first = bridge.checkAssets("b2", 1_000);
  expect(bridge.checkAssets("b2", 1_000)).toBe(first);
  const other = bridge.checkAssets("c3", 1_000);
  receive({ type: "assets.ready", version: "" });
  for (const version of ["b2", "b2"]) receive({ type: "assets.ready", version });
  expect(await first).toEqual({ type: "assets.ready", version: "b2" });
  vi.advanceTimersByTime(1_000);
  expect(await other).toBeNull();
  void bridge.checkAssets("c3", 1_000);
  expect(sent()).toEqual(["b2", "c3", "c3"].map((version) => ({ type: "assets.check", version })));
});

test("a listener that throws is reported and does not stop the others", () => {
  const reportError = vi.fn();
  vi.stubGlobal("reportError", reportError);
  const { bridge, receive } = nativeShell();
  const after = vi.fn();
  bridge.on("audio.remote", () => { throw new Error("broken"); });
  const stop = bridge.on("audio.remote", after);
  expect(receive({ type: "audio.remote", command: "next" })).toBe(true);
  stop();
  receive({ type: "audio.remote", command: "next" });
  expect(after).toHaveBeenCalledTimes(1);
  expect(reportError).toHaveBeenCalledTimes(2);
});

test("downloads follow the shell", () => {
  const { bridge, receive } = nativeShell({ downloads: ["t1"] });
  receive({ type: "audio.downloads", ids: ["t2"], active: { t3: 0.5 } });
  expect(bridge.downloads()).toEqual({ ids: new Set(["t2"]), active: new Map([["t3", 0.5]]) });
});

test.each(["webkit", "messageHandlers"])("a %s that throws when read means a browser", (name) => {
  const broken = { get: () => { throw new Error("denied"); } };
  const scope: NativeScope = { SproutNativeBoot: boot };
  if (name === "webkit") Object.defineProperty(scope, "webkit", broken);
  else scope.webkit = Object.defineProperty({}, "messageHandlers", broken);
  const bridge = createNativeBridge(scope);
  expect([bridge.available, bridge.post("audio.stop", {})]).toEqual([false, false]);
});
