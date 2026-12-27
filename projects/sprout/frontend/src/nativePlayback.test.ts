import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createNativeBridge } from "./nativeBridge";
import { attachNativePlayback, type NativeTrack } from "./nativePlayback";
import { audioState, nativeShell, setHidden } from "./nativeShell.fixture";

const src = "https://files.example/a.mp3";
const track: NativeTrack = { id: "t1", title: "One", artist: "Course", kind: "episode" };
let detach = () => {};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  detach();
  setHidden(false);
  vi.useRealTimers();
});

function player({ url = src, playing = true, at = 30 } = {}) {
  const media = document.createElement("audio");
  let paused = !playing;
  let currentTime = at;
  Object.defineProperties(media, {
    paused: { get: () => paused },
    currentTime: { get: () => currentTime, set: (value: number) => { currentTime = value; } },
  });
  media.play = vi.fn(async () => {
    paused = false;
    media.dispatchEvent(new Event("play"));
  });
  media.pause = vi.fn(() => {
    if (paused) return;
    paused = true;
    media.dispatchEvent(new Event("pause"));
  });
  media.src = url;
  return media;
}

function start(media = player(), changes: Partial<NativeTrack> = {}) {
  const shell = nativeShell();
  detach = attachNativePlayback(shell.bridge, media, () => ({ ...track, ...changes }));
  return { ...shell, media, types: () => shell.sent().map(({ type }) => type) };
}
const settle = () => vi.advanceTimersByTimeAsync(0);

test("hands the sound over when hidden and takes it back at the shell's time", async () => {
  const { media, sent, types, receive } = start();
  media.playbackRate = 1.5;
  media.volume = 0.5;
  setHidden(true);
  expect(media.paused).toBe(true);
  expect(sent()).toEqual([
    { type: "audio.load", id: "t1", url: src, title: "One", artist: "Course", position: 30, rate: 1.5, autoplay: true, kind: "episode" },
    { type: "audio.volume", volume: 0.5, muted: false },
  ]);
  setHidden(false);
  receive({ ...audioState, id: "other", time: 500 });
  receive({ ...audioState, time: 0, heard: [] });
  receive({ ...audioState, seeking: true, time: 70 });
  await settle();
  expect(types()).not.toContain("audio.stop");
  receive({ ...audioState, time: 90 });
  await settle();
  expect(types().at(-1)).toBe("audio.stop");
  expect([media.currentTime, media.paused]).toEqual([90, false]);
});

test.each([
  ["paused on the lock screen", { paused: true, time: 50 }, 50, true],
  ["played to the end", { paused: true, ended: true, time: 66.8 }, 66.55, false],
  ["failed in the shell", { paused: true, time: 0, error: "Audio unavailable" }, 30, true],
])("%s", async (_name, change, time, paused) => {
  const { media, receive } = start();
  setHidden(true);
  setHidden(false);
  receive({ ...audioState, ...change });
  await settle();
  expect(media.currentTime).toBeCloseTo(time);
  expect(media.paused).toBe(paused);
});

test("without a fresh report it uses the last one, or its own time", async () => {
  const { media, types, receive } = start();
  setHidden(true);
  receive({ ...audioState, time: 41 });
  setHidden(false);
  await vi.advanceTimersByTimeAsync(1_500);
  expect([media.currentTime, media.paused, types().at(-1)]).toEqual([41, false, "audio.stop"]);
  setHidden(true);
  setHidden(false);
  await vi.advanceTimersByTimeAsync(1_500);
  expect([media.currentTime, media.paused]).toEqual([41, false]);
});

test("hiding again before the answer leaves the sound with the shell", async () => {
  const { media, types } = start();
  setHidden(true);
  setHidden(false);
  setHidden(true);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(types()).toEqual(["audio.load", "audio.volume"]);
  await media.play();
  expect(media.paused).toBe(true);
});

test("a pause by the system just before hiding still counts as playing, an older one does not", () => {
  const { media, types } = start();
  media.pause();
  vi.advanceTimersByTime(1_000);
  setHidden(true);
  expect(types()).toEqual([]);
  setHidden(false);
  void media.play();
  media.pause();
  vi.advanceTimersByTime(100);
  setHidden(true);
  expect(types()).toContain("audio.load");
});

test.each([
  ["a paused player", () => player({ playing: false })],
  ["a file held in the page", () => player({ url: "blob:https://sprout.test/1" })],
  ["picture in picture", () => Object.assign(player(), { webkitPresentationMode: "picture-in-picture" })],
])("%s stays in the page", (_name, create) => {
  const { types } = start(create());
  setHidden(true);
  expect(types()).toEqual([]);
});

test("a shell that cannot be reached leaves the page playing", () => {
  const { media, postMessage } = start();
  postMessage.mockImplementation(() => { throw new Error("gone"); });
  setHidden(true);
  expect(media.paused).toBe(false);
});

test("closing the player stops the shell", () => {
  const { types } = start();
  setHidden(true);
  detach();
  expect(types().at(-1)).toBe("audio.stop");
});

test("a track that never replaces the last one is stopped when the page is back", () => {
  const { types, receive } = start(player(), { onRemote: () => true });
  setHidden(true);
  receive({ type: "audio.remote", command: "next" });
  detach();
  expect(types().at(-1)).toBe("audio.pause");
  setHidden(false);
  expect(types().at(-1)).toBe("audio.stop");
});

test("cleaning up an earlier play of a track leaves a newer play of it alone", async () => {
  const { bridge, media: first, types, receive } = start(player(), { onRemote: () => true });
  const open = (id: string) => {
    const media = player({ playing: false, at: 0 });
    detach = attachNativePlayback(bridge, media, () => ({ ...track, id, startNow: true, onRemote: () => true }));
    return media;
  };
  setHidden(true);
  receive({ type: "audio.remote", command: "next" });
  detach();
  open("t2");
  receive({ type: "audio.remote", command: "previous" });
  detach();
  const again = open("t1");
  expect(types().filter((type) => type === "audio.load")).toHaveLength(3);
  setHidden(false);
  expect(types()).not.toContain("audio.stop");
  receive({ ...audioState, time: 12 });
  await settle();
  expect(types().filter((type) => type === "audio.stop")).toHaveLength(1);
  expect([again.currentTime, again.paused, first.paused]).toEqual([12, false, true]);
});

test("a browser keeps playing in the page", () => {
  const media = player();
  detach = attachNativePlayback(createNativeBridge({}), media, () => track);
  setHidden(true);
  expect(media.pause).not.toHaveBeenCalled();
});
