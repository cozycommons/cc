import type { NativeBridge } from "./nativeBridge";

const CHECK_MS = 60_000;
const DOWNLOAD_MS = 120_000;
const IDLE_MS = 10_000;
const TRY_MS = 2_000;
const inputEvents = ["pointerdown", "touchstart", "keydown", "input", "scroll"] as const;
const openWork = '[role="dialog"], dialog[open], .tb-player, [data-unsaved="true"]';

function pageIsBusy(): boolean {
  const { activeElement: focused } = document;
  const typing = focused instanceof HTMLElement && (focused.isContentEditable || focused.matches("input, textarea, select"));
  const playing = [...document.querySelectorAll<HTMLMediaElement>("video, audio")].some((media) => !media.paused);
  return typing || playing || window.scrollY > 0 || document.querySelector(openWork) !== null;
}

async function serverVersion(signal: AbortSignal): Promise<string | null> {
  try {
    const response = await fetch("/api/version", { cache: "no-store", signal });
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
  const watching = new AbortController();
  /** Null until the server first names a build, so a build the shell already holds is kept until then. */
  let wanted: string | null = null;
  let ready = "";
  let applied = "";
  let lastInput = Date.now();
  let checking = false;

  const touched = () => {
    lastInput = Date.now();
  };
  const check = async () => {
    if (document.hidden || checking || navigator.onLine === false) return;
    checking = true;
    const version = await serverVersion(watching.signal);
    checking = false;
    if (!version || watching.signal.aborted) return;
    wanted = version === bridge.shellVersion ? "" : version;
    if (ready !== wanted) ready = "";
    if (wanted && !ready) void bridge.checkAssets(wanted, DOWNLOAD_MS);
  };
  const apply = () => {
    if (!ready || ready === applied || document.hidden || Date.now() - lastInput < IDLE_MS || !canReload() || pageIsBusy()) return;
    if (bridge.post("assets.apply", { version: ready })) applied = ready;
  };
  const visible = () => {
    touched();
    void check();
  };
  const stopReady = bridge.on("assets.ready", ({ version }) => {
    if (version && version !== (wanted ?? version)) return;
    ready = version === bridge.shellVersion ? "" : version;
    applied = "";
  });
  for (const name of inputEvents) window.addEventListener(name, touched, { capture: true, passive: true });
  document.addEventListener("visibilitychange", visible);
  const online = () => void check();
  window.addEventListener("online", online);
  const timers = [setInterval(() => void check(), CHECK_MS), setInterval(apply, TRY_MS)];
  void check();

  return () => {
    watching.abort();
    stopReady();
    window.removeEventListener("online", online);
    for (const name of inputEvents) window.removeEventListener(name, touched, { capture: true });
    document.removeEventListener("visibilitychange", visible);
    timers.forEach(clearInterval);
  };
}
