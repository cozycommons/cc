import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createLearnerStorage, learnerStorage } from "./learnerStorage";
import { nativeShell } from "./nativeShell.fixture";

const key = "sprout:0b8f3c52-6d1e-4c7a-9f20-5a4e1d7c9b36:journey-view";

beforeEach(() => window.localStorage.clear());
afterEach(() => vi.restoreAllMocks());

const fullStorage = () =>
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });

test("a browser uses localStorage alone, errors included", () => {
  learnerStorage.setItem(key, "detailed");
  expect(window.localStorage.getItem(key)).toBe("detailed");
  expect(learnerStorage.getItem(key)).toBe("detailed");
  learnerStorage.removeItem(key);
  expect(window.localStorage.getItem(key)).toBeNull();
  fullStorage();
  expect(() => learnerStorage.setItem(key, "simple")).toThrow("full");
});

test("the shell's copy survives a cleared or full localStorage", () => {
  const { bridge, sent } = nativeShell({ storage: { [key]: "detailed" } });
  const storage = createLearnerStorage(bridge.records);
  expect(storage.getItem(key)).toBe("detailed");
  storage.setItem(key, "simple");
  expect(window.localStorage.getItem(key)).toBe("simple");
  fullStorage();
  storage.setItem(key, "detailed");
  expect(storage.getItem(key)).toBe("detailed");
  storage.removeItem(key);
  expect(storage.getItem(key)).toBeNull();
  expect(sent()).toEqual([
    { type: "storage.set", key, value: "simple" },
    { type: "storage.set", key, value: "detailed" },
    { type: "storage.remove", key },
  ]);
});

test("a value saved before the shell kept this key is copied to it once", () => {
  window.localStorage.setItem(key, "detailed");
  const { bridge, sent } = nativeShell();
  const storage = createLearnerStorage(bridge.records);
  expect([storage.getItem(key), storage.getItem(key)]).toEqual(["detailed", "detailed"]);
  expect(sent()).toEqual([{ type: "storage.set", key, value: "detailed" }]);
});

test("a key or value the shell does not take stays in localStorage", () => {
  const { bridge, sent, postMessage } = nativeShell({ storage: { [key]: "old" } });
  const storage = createLearnerStorage(bridge.records);
  storage.setItem("sprout:null:journey-view", "detailed");
  expect(storage.getItem("sprout:null:journey-view")).toBe("detailed");
  expect(sent()).toEqual([]);
  postMessage.mockImplementation(() => { throw new Error("gone"); });
  storage.setItem(key, "new");
  expect(storage.getItem(key)).toBe("new");
});
