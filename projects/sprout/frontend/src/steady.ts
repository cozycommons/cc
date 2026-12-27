import { useSyncExternalStore } from "react";

export const SIGNED_OUT_EVENT = "sprout:signed-out";
export const BOOT_RETRY_MS = [4_000, 8_000, 15_000, 30_000];

const READ_RETRY_MS = [300, 900];
const busy = new Set([502, 503, 504]);
const reloadKey = "sprout:chunk-reload";
const RELOAD_WINDOW_MS = 60_000;
const chunkFailure = /dynamically imported module|importing a module script|unable to preload css|valid javascript mime type/i;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const isRead = (init: RequestInit) => (init.method ?? "GET").toUpperCase() === "GET";

export async function steadyFetch(input: string, init: RequestInit = {}, repeatable = isRead(init)): Promise<Response> {
  const delays = repeatable ? READ_RETRY_MS : [];
  for (const delay of delays) {
    try {
      const response = await fetch(input, init);
      if (!busy.has(response.status)) return response;
    } catch (error) {
      if (init.signal?.aborted) throw error;
    }
    await wait(delay);
  }
  return fetch(input, init);
}

/** Settles by the time limit even when `run` ignores its signal. */
export async function within<T>(ms: number, outer: AbortSignal | null | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  outer?.throwIfAborted();
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort(outer?.reason);
  const timer = setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
  outer?.addEventListener("abort", stop, { once: true });
  const stopped = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  try {
    return await Promise.race([run(signal), stopped]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", stop);
  }
}

export function reloadForNewVersion(error: unknown): boolean {
  if (!(error instanceof Error) || !chunkFailure.test(error.message)) return false;
  try {
    const last = Number(window.sessionStorage.getItem(reloadKey));
    if (Date.now() - last < RELOAD_WINDOW_MS) return false;
    window.sessionStorage.setItem(reloadKey, String(Date.now()));
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}

function subscribe(onChange: () => void) {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

export const useOnline = () => useSyncExternalStore(subscribe, () => navigator.onLine);
