import { learnerOf, nativeBridge, type NativeBridge } from "./nativeBridge";

/** `localStorage` that never throws. It can be blocked, full or absent, and then it holds nothing. */
export const pageStorage = {
  get(key: string): string | null {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string): boolean {
    try {
      window.localStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  },
  remove(key: string): void {
    try {
      window.localStorage.removeItem(key);
    } catch {
      return;
    }
  },
  keys(): string[] {
    try {
      return Object.keys(window.localStorage);
    } catch {
      return [];
    }
  },
};

/** Marks a removed value, because a reload can bring it back in the shell's boot data. */
const REMOVED = ":removed";
const removedKey = (key: string) => key + REMOVED;
const valueKey = (key: string) => (key.endsWith(REMOVED) ? key.slice(0, -REMOVED.length) : key);

/**
 * A learner's `sprout:<user>:<name>` values. In a browser this is `localStorage`. The native iOS shell also keeps a
 * durable copy, because iOS can clear a web view's `localStorage`. The shell can hand back an old copy after a reload
 * or a failed write, so `localStorage` is read first and the shell's copy is used only when it has nothing.
 */
export function createLearnerStorage(records: NativeBridge["records"]) {
  /** Null until the account is known, and then only values that belong to no one account can be used. */
  let learner: string | null = null;
  const readable = (key: string) => [null, learner].includes(learnerOf(key));

  return {
    /** Call at sign-in and, with null, at sign-out. Every other learner's values are removed. */
    setLearner(userId: string | null): void {
      learner = userId;
      records?.setLearner(userId);
      for (const key of pageStorage.keys()) {
        if (readable(key)) continue;
        records?.removeItem(valueKey(key));
        pageStorage.remove(key);
      }
    },
    getItem(key: string): string | null {
      if (!readable(key)) return null;
      const saved = pageStorage.get(key);
      if (saved !== null) {
        records?.setItem(key, saved);
        return saved;
      }
      if (!records) return null;
      if (pageStorage.get(removedKey(key)) !== null) {
        records.removeItem(key);
        return null;
      }
      const kept = records.getItem(key);
      if (kept !== null) pageStorage.set(key, kept);
      return kept;
    },
    setItem(key: string, value: string): void {
      if (!readable(key)) return;
      const kept = records?.setItem(key, value) ?? false;
      const saved = pageStorage.set(key, value);
      if (!saved && !kept) return;
      // An older value left here would be read before the shell's new one.
      if (!saved) pageStorage.remove(key);
      if (records) pageStorage.remove(removedKey(key));
    },
    removeItem(key: string): void {
      if (!readable(key)) return;
      records?.removeItem(key);
      pageStorage.remove(key);
      if (records) pageStorage.set(removedKey(key), "1");
    },
  };
}

export const learnerStorage = createLearnerStorage(nativeBridge.records);
