/** Messages to and from the native iOS shell, contract version 1. In a browser nothing is sent and nothing arrives. */
const CONTRACT_VERSION = 1;

const text = (value: unknown): value is string => typeof value === "string";
const flag = (value: unknown): value is boolean => typeof value === "boolean";
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const textList = (value: unknown): value is string[] => Array.isArray(value) && value.every(text);
const ranges = (value: unknown): value is [number, number][] =>
  Array.isArray(value) && value.every((range) => Array.isArray(range) && range.length === 2 && range.every(finite));
const progress = (value: unknown): value is Record<string, number> => isRecord(value) && Object.values(value).every(finite);
const oneOf = <const T extends string>(...names: T[]) => (value: unknown): value is T => names.some((name) => name === value);
const optional = <T>(guard: (value: unknown) => value is T) => (value: unknown): value is T | undefined =>
  value === undefined || guard(value);

const toNative = {
  "assets.check": { version: text },
  "assets.apply": { version: text },
  "storage.set": { key: text, value: text },
  "storage.remove": { key: text },
  "audio.load": {
    id: text, url: text, title: text, artist: text, position: finite, rate: finite, autoplay: flag,
    kind: optional(oneOf("episode", "video")),
  },
  "audio.play": {},
  "audio.pause": {},
  "audio.seek": { time: finite },
  "audio.rate": { rate: finite },
  "audio.volume": { volume: finite, muted: flag },
  "audio.stop": {},
  "audio.download": { id: text, url: text },
  "audio.forget": { id: text },
  haptic: { style: oneOf("light", "medium", "heavy", "success", "warning", "error", "selection") },
};

const toWeb = {
  "assets.ready": { version: text },
  "audio.state": {
    id: text, time: finite, duration: finite, paused: flag, rate: finite, ended: flag, seeking: flag, heard: ranges,
    error: optional(text),
  },
  "audio.remote": { command: oneOf("next", "previous") },
  "audio.downloads": { ids: textList, active: progress },
};

type Guard = (value: unknown) => boolean;
type Spec = Record<string, Guard>;
type Guarded<G> = G extends (value: unknown) => value is infer T ? T : never;
type OptionalKeys<S> = { [K in keyof S]: undefined extends Guarded<S[K]> ? K : never }[keyof S];
type Fields<S> = { [K in Exclude<keyof S, OptionalKeys<S>>]: Guarded<S[K]> } & { [K in OptionalKeys<S>]?: Guarded<S[K]> };

export type ToNativeType = keyof typeof toNative;
export type ToNativeFields<T extends ToNativeType> = Fields<(typeof toNative)[T]>;
export type ToWebType = keyof typeof toWeb;
type AnyToWeb = { [T in ToWebType]: { type: T } & Fields<(typeof toWeb)[T]> }[ToWebType];
export type ToWeb<T extends ToWebType> = Extract<AnyToWeb, { type: T }>;
export type AudioState = ToWeb<"audio.state">;

const fits = (specs: Record<string, Spec>, type: string, fields: Record<string, unknown>) =>
  Object.hasOwn(specs, type) && Object.entries(specs[type]).every(([name, guard]) => guard(fields[name]));

const isOfType = <T extends ToWebType>(message: AnyToWeb, type: T): message is ToWeb<T> => message.type === type;
const isToWeb = (value: unknown): value is AnyToWeb => isRecord(value) && text(value.type) && fits(toWeb, value.type, value);

/** The shell keeps only keys it knows and drops the rest without an answer, so any other key is refused here. */
const DURABLE_KEY = /^sprout-(?:profile-cache|profile|resume|audio|review|words|characters)-v1$/;
/** `sprout:<user id or "local">:<name>`. The shell uses each key as a file name, so its characters and length are limited. */
const HOSTED_KEY =
  /^sprout:(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|local):[a-z][a-z0-9-]*(?::[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)*$/;
const MAX_HOSTED_KEY = 200;
const isDurable = (key: string) => DURABLE_KEY.test(key) || (key.length <= MAX_HOSTED_KEY && HOSTED_KEY.test(key));

const NOT_LEARNERS = ["local", "null", "libraries"];
/** The user id in a `sprout:<user id>:<name>` key, or null for a key that belongs to no one account. */
export function learnerOf(key: string): string | null {
  const owner = /^sprout:([^:]+):/.exec(key)?.[1];
  return owner === undefined || NOT_LEARNERS.includes(owner) ? null : owner;
}

function readBoot(value: unknown) {
  if (!isRecord(value) || value.version !== CONTRACT_VERSION) return null;
  const entries = (field: unknown) => (isRecord(field) ? Object.entries(field) : []);
  return {
    shell: text(value.shell) ? value.shell : "none",
    liveUpdates: value.liveUpdates === true,
    updatedInPlace: value.updatedInPlace === true,
    storage: new Map(entries(value.storage).filter((entry): entry is [string, string] => text(entry[1]))),
    downloads: Array.isArray(value.downloads) ? value.downloads.filter(text) : [],
    resume: new Map(
      entries(value.resume).flatMap(([id, saved]) =>
        isRecord(saved) && finite(saved.position) && finite(saved.at) ? [[id, { position: saved.position, at: saved.at }] as const] : [],
      ),
    ),
  };
}

export interface NativeScope {
  webkit?: { messageHandlers?: { sprout?: { postMessage(message: unknown): unknown } } };
  SproutNativeBoot?: unknown;
  SproutNative?: { receive(message: unknown): boolean };
}

declare global {
  interface Window extends NativeScope {}
}

function findHandler(scope: NativeScope) {
  try {
    return scope.webkit?.messageHandlers?.sprout;
  } catch {
    return undefined;
  }
}

export function createNativeBridge(scope: NativeScope) {
  const handler = findHandler(scope);
  const boot = handler ? readBoot(scope.SproutNativeBoot) : null;
  const available = boot !== null;
  const listeners = new Set<(message: AnyToWeb) => void>();
  const asked = new Map<string, Promise<ToWeb<"assets.ready"> | null>>();
  let downloads = { ids: new Set(boot?.downloads), active: new Map<string, number>() };

  function post<T extends ToNativeType>(type: T, fields: ToNativeFields<T>): boolean {
    if (!handler || !available || !fits(toNative, type, fields)) return false;
    try {
      handler.postMessage({ ...fields, type });
      return true;
    } catch {
      return false;
    }
  }

  function on<T extends ToWebType>(type: T, listener: (message: ToWeb<T>) => void): () => void {
    const matching = (message: AnyToWeb) => {
      if (isOfType(message, type)) listener(message);
    };
    listeners.add(matching);
    return () => void listeners.delete(matching);
  }

  function receive(message: unknown): boolean {
    if (!isToWeb(message)) return false;
    for (const listener of listeners) {
      try {
        listener(message);
      } catch (error) {
        reportError(error);
      }
    }
    return true;
  }

  /** The next message that matches, or null when none comes in time. */
  function next<T extends ToWebType>(type: T, matches: (message: ToWeb<T>) => boolean, timeoutMs: number) {
    if (!available) return Promise.resolve(null);
    return new Promise<ToWeb<T> | null>((resolve) => {
      const finish = (message: ToWeb<T> | null) => {
        clearTimeout(timer);
        stop();
        resolve(message);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      const stop = on(type, (message) => {
        if (matches(message)) finish(message);
      });
    });
  }

  /**
   * Asks the shell to have `version` ready. The contract has no request ids, so the version pairs question and answer,
   * and asking again while one is open joins it.
   */
  function checkAssets(version: string, timeoutMs: number): Promise<ToWeb<"assets.ready"> | null> {
    const open = asked.get(version);
    if (open) return open;
    const answer = next("assets.ready", (message) => message.version === version, timeoutMs);
    if (!post("assets.check", { version })) return Promise.resolve(null);
    const settled = answer.finally(() => asked.delete(version));
    asked.set(version, settled);
    return settled;
  }

  function createRecords(saved: Map<string, string>, bootStorage: unknown) {
    let learner: string | null = null;
    const removed = new Set<string>();
    const readable = (key: string) => [null, learner].includes(learnerOf(key));
    /** The boot data can be older than what the shell keeps, so a key it lacks is removed from the shell too, once. */
    const removeItem = (key: string) => {
      const known = saved.delete(key);
      if (isRecord(bootStorage)) Reflect.deleteProperty(bootStorage, key);
      if (removed.has(key) || (!known && !isDurable(key))) return;
      if (post("storage.remove", { key })) removed.add(key);
    };
    return {
      /** Until this is called no learner's values can be read. Every other learner's are removed from the shell. */
      setLearner(userId: string | null) {
        learner = userId;
        for (const key of saved.keys()) if (!readable(key)) removeItem(key);
      },
      getItem: (key: string) => (readable(key) ? (saved.get(key) ?? null) : null),
      /** False when the shell would not keep it. The caller still owns the value. */
      setItem(key: string, value: string): boolean {
        if (!isDurable(key) || !readable(key)) return false;
        if (saved.get(key) === value) return true;
        if (!post("storage.set", { key, value })) return false;
        saved.set(key, value);
        removed.delete(key);
        return true;
      },
      removeItem,
      keys: () => [...saved.keys()].filter(readable),
    };
  }

  if (available) {
    scope.SproutNative = { receive };
    on("audio.downloads", ({ ids, active }) => {
      downloads = { ids: new Set(ids), active: new Map(Object.entries(active)) };
    });
  }

  return {
    available,
    shellVersion: boot?.shell ?? null,
    liveUpdates: boot?.liveUpdates ?? false,
    updatedInPlace: boot?.updatedInPlace ?? false,
    records: boot ? createRecords(boot.storage, isRecord(scope.SproutNativeBoot) ? scope.SproutNativeBoot.storage : null) : null,
    post,
    on,
    next,
    checkAssets,
    haptic: (style: ToNativeFields<"haptic">["style"]) => post("haptic", { style }),
    /** Where the shell last left an episode, for sound played after the page was closed. */
    resume: (id: string) => boot?.resume.get(id) ?? null,
    downloads: () => downloads,
  };
}

export type NativeBridge = ReturnType<typeof createNativeBridge>;

export const nativeBridge = createNativeBridge(window);
