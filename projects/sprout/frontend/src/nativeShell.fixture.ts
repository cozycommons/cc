import { vi } from "vitest";
import { createNativeBridge, type NativeScope } from "./nativeBridge";

export const boot = {
  version: 1, platform: "ios", shell: "a1", liveUpdates: true, updatedInPlace: false,
  storage: {}, downloads: [], resume: {},
};

export const audioState = {
  type: "audio.state", id: "t1", time: 31.2, duration: 66.8, paused: false, rate: 1, ended: false, seeking: false, heard: [[0, 31.2]],
};

export function nativeShell(changes: Record<string, unknown> = {}) {
  const postMessage = vi.fn((_message: unknown): unknown => undefined);
  const scope: NativeScope = { webkit: { messageHandlers: { sprout: { postMessage } } }, SproutNativeBoot: { ...boot, ...changes } };
  const bridge = createNativeBridge(scope);
  return {
    scope,
    bridge,
    postMessage,
    sent: () => postMessage.mock.calls.map(([message]) => message as { type: string }),
    receive: (message: unknown) => scope.SproutNative?.receive(message),
  };
}

export function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}
