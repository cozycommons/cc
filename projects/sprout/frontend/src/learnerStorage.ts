import { nativeBridge, type NativeBridge } from "./nativeBridge";

/**
 * A learner's `sprout:<user>:<name>` values. In a browser this is `localStorage`. The native iOS shell also keeps a
 * durable copy, which is read first because iOS can clear a web view's `localStorage`.
 */
export function createLearnerStorage(records: NativeBridge["records"]) {
  function keep(key: string, value: string): boolean {
    if (!records) return false;
    if (records.setItem(key, value)) return true;
    // An older copy left behind would hide the new value.
    records.removeItem(key);
    return false;
  }

  return {
    getItem(key: string): string | null {
      const kept = records?.getItem(key) ?? null;
      if (kept !== null) return kept;
      const saved = window.localStorage.getItem(key);
      if (saved !== null) keep(key, saved);
      return saved;
    },
    setItem(key: string, value: string): void {
      const kept = keep(key, value);
      try {
        window.localStorage.setItem(key, value);
      } catch (error) {
        if (!kept) throw error;
      }
    },
    removeItem(key: string): void {
      records?.removeItem(key);
      window.localStorage.removeItem(key);
    },
  };
}

export const learnerStorage = createLearnerStorage(nativeBridge.records);
