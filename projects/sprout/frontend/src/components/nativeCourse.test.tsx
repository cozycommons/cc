import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { FridgeLibraryItem } from "../api";

const postMessage = vi.hoisted(() => {
  const send = vi.fn((_message: { type: string; url?: string; title?: string; kind?: string }) => undefined);
  window.webkit = { messageHandlers: { sprout: { postMessage: (message) => send(message as Parameters<typeof send>[0]) } } };
  window.SproutNativeBoot = { version: 1, platform: "ios", shell: "a1", liveUpdates: true, storage: {}, downloads: [], resume: {} };
  return send;
});
import { audioState, setHidden } from "../nativeShell.fixture";
import { FridgeCourses } from "./FridgeCourses";

const member = (path: string, content_type: string) => ({ path, size: 1, content_type, state: "hot", pinned: false });
const library = { library_id: "lib-1", label: "sprout-daily-cantonese", kind: "media" } as FridgeLibraryItem;
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockReturnValue();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) =>
    String(input).endsWith("/ticket")
      ? Response.json({ base_url: "https://files.example/t/", expires_at: new Date(Date.now() + 3_600_000).toISOString() })
      : Response.json({
          members: [member("unit1/first_talk.mp3", "audio/mpeg"), member("notes.pdf", "application/pdf"), member("unit1/second_talk.mp3", "audio/mpeg")],
          next: null,
        })));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  setHidden(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const player = () => container.querySelector<HTMLAudioElement>('[data-testid="sprout-fridge-audio"]');
const loads = () => postMessage.mock.calls.map(([message]) => message).filter(({ type }) => type === "audio.load");

test("Next on the lock screen plays the next recording in the shell, and the page takes that one back", async () => {
  await act(async () => root.render(<FridgeCourses items={[library]} />));
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Play First talk"]')?.click());
  const first = player();
  expect(first?.src).toBe("https://files.example/t/unit1/first_talk.mp3");
  Object.defineProperty(first, "paused", { value: false });

  await act(async () => setHidden(true));
  expect(loads()).toMatchObject([{ url: first?.src, title: "First talk", kind: "episode" }]);
  await act(async () => void window.SproutNative?.receive({ type: "audio.remote", command: "previous" }));
  expect(loads()).toHaveLength(1);
  await act(async () => void window.SproutNative?.receive({ type: "audio.remote", command: "next" }));
  expect(loads()).toHaveLength(2);
  const [, second] = loads();
  expect(second).toMatchObject({ url: "https://files.example/t/unit1/second_talk.mp3", title: "Second talk", position: 0 });

  await act(async () => setHidden(false));
  await act(async () => void window.SproutNative?.receive({ ...audioState, id: (second as { id?: string }).id, time: 12 }));
  expect(player()?.src).toBe(second.url);
  expect(player()?.currentTime).toBe(12);
  expect(postMessage.mock.calls.map(([{ type }]) => type).filter((type) => type === "audio.stop")).toHaveLength(1);
});
