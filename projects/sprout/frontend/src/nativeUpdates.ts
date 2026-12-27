import type { NativeBridge } from "./nativeBridge";

const CHECK_MS = 60_000;
const DOWNLOAD_MS = 120_000;
const IDLE_MS = 10_000;
const TRY_MS = 2_000;
const inputEvents = ["pointerdown", "touchstart", "keydown", "input", "scroll"] as const;
const openWork = '[role="dialog"], dialog[open], .tb-player';

function pageIsBusy(): boolean {
  const { activeElement: focused } = document;
  const typing = focused instanceof HTMLElement && (focused.isContentEditable || focused.matches("input, textarea, select"));
  const playing = [...document.querySelectorAll<HTMLMediaElement>("video, audio")].some((media) => !media.paused);
  return typing || playing || window.scrollY > 0 || document.querySelector(openWork) !== null;
}

async function serverVersion(): Promise<string | null> {
  try {
    const response = await fetch("/api/version", { cache: "no-store" });
    const body: unknown = response.ok ? await response.json() : null;
    return body && typeof body === "object" && "version" in body && typeof body.version === "string" ? body.version : null;
  } catch {
    return null;
  }
}

/**
 * Asks the native iOS shell to fetch a new build, then lets it reload once nothing on screen can be lost.
 * A build that never finds a quiet moment is used the next time the app starts.
 */
export function watchNativeUpdates(bridge: NativeBridge, canReload: () => boolean): () => void {
  if (!bridge.available || !bridge.liveUpdates) return () => undefined;
  let ready = "";
  let lastInput = Date.now();
  let checking = false;

  const touched = () => {
    lastInput = Date.now();
  };
  const check = async () => {
    if (document.hidden || checking) return;
    checking = true;
    const version = await serverVersion();
    checking = false;
    if (version && version !== bridge.shellVersion && version !== ready) void bridge.checkAssets(version, DOWNLOAD_MS);
  };
  const apply = () => {
    if (!ready || document.hidden || Date.now() - lastInput < IDLE_MS || !canReload() || pageIsBusy()) return;
    bridge.post("assets.apply", { version: ready });
  };
  const visible = () => {
    touched();
    void check();
  };
  const stopReady = bridge.on("assets.ready", ({ version }) => {
    ready = version;
  });
  for (const name of inputEvents) window.addEventListener(name, touched, { capture: true, passive: true });
  document.addEventListener("visibilitychange", visible);
  const timers = [setInterval(() => void check(), CHECK_MS), setInterval(apply, TRY_MS)];
  void check();

  return () => {
    stopReady();
    for (const name of inputEvents) window.removeEventListener(name, touched, { capture: true });
    document.removeEventListener("visibilitychange", visible);
    timers.forEach(clearInterval);
  };
}
