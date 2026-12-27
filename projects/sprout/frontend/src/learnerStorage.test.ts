import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createLearnerStorage } from "./learnerStorage";
import { nativeShell } from "./nativeShell.fixture";

const user = "0b8f3c52-6d1e-4c7a-9f20-5a4e1d7c9b36";
const other = "7d2c9a10-3b4e-4f5a-8c6d-1e2f3a4b5c6d";
const key = `sprout:${user}:journey-view`;

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const fullStorage = () =>
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });

/** One page load with this boot data. */
function visit(storage: Record<string, string> = {}, learner: string | null = user) {
  const shell = nativeShell({ storage });
  const values = createLearnerStorage(shell.bridge.records);
  values.setLearner(learner);
  return { ...shell, values };
}
const browser = () => createLearnerStorage(null);

test("a browser uses localStorage alone", () => {
  const values = browser();
  values.setItem(key, "detailed");
  expect(window.localStorage.getItem(key)).toBe("detailed");
  expect(values.getItem(key)).toBe("detailed");
  values.removeItem(key);
  expect(window.localStorage).toHaveLength(0);
});

test("the shell's copy survives a cleared or full localStorage", () => {
  const { values, sent } = visit({ [key]: "detailed" });
  expect(values.getItem(key)).toBe("detailed");
  expect(window.localStorage.getItem(key)).toBe("detailed");
  values.setItem(key, "simple");
  expect(window.localStorage.getItem(key)).toBe("simple");
  fullStorage();
  values.setItem(key, "detailed");
  expect(values.getItem(key)).toBe("detailed");
  values.removeItem(key);
  expect(values.getItem(key)).toBeNull();
  expect(sent()).toEqual([
    { type: "storage.set", key, value: "simple" },
    { type: "storage.set", key, value: "detailed" },
    { type: "storage.remove", key },
  ]);
});

test("a value saved before the shell kept this key is copied to it once", () => {
  window.localStorage.setItem(key, "detailed");
  const { values, sent } = visit();
  expect([values.getItem(key), values.getItem(key)]).toEqual(["detailed", "detailed"]);
  expect(sent()).toEqual([{ type: "storage.set", key, value: "detailed" }]);
});

test("a key the shell does not take stays in localStorage", () => {
  const { values, sent } = visit();
  values.setItem("sprout:null:journey-view", "detailed");
  expect(values.getItem("sprout:null:journey-view")).toBe("detailed");
  expect(sent()).toEqual([]);
});

test("a reload with the first boot data keeps the newer value and sends it to the shell again", () => {
  const boot = { [key]: "simple" };
  visit(boot).values.setItem(key, "detailed");
  const { values, sent } = visit(boot);
  expect(values.getItem(key)).toBe("detailed");
  expect(sent()).toEqual([{ type: "storage.set", key, value: "detailed" }]);
});

test("a reload with the first boot data does not bring back a removed value", () => {
  const boot = { [key]: "simple" };
  visit(boot).values.removeItem(key);
  const { values, sent } = visit(boot);
  expect(values.getItem(key)).toBeNull();
  expect(sent()).toEqual([{ type: "storage.remove", key }]);
  values.setItem(key, "detailed");
  window.localStorage.removeItem(key);
  expect(values.getItem(key)).toBe("detailed");
});

test("a write the shell did not take wins over its old value after a restart", () => {
  const boot = { [key]: "simple" };
  const { values: before, postMessage } = visit(boot);
  postMessage.mockImplementation(() => { throw new Error("gone"); });
  before.setItem(key, "detailed");
  expect(before.getItem(key)).toBe("detailed");
  const { values, sent } = visit(boot);
  expect(values.getItem(key)).toBe("detailed");
  expect(window.localStorage.getItem(key)).toBe("detailed");
  expect(sent()).toEqual([{ type: "storage.set", key, value: "detailed" }]);
});

describe.each([["signing out", null], ["changing account", other]])("%s", (_name, next) => {
  test.each([["the shell", () => visit()], ["a browser", () => ({ values: browser(), bridge: null, sent: () => [] })]])(
    "removes the last learner's values in %s",
    (where, start) => {
      const { values, bridge, sent } = start();
      const kept = ["sprout:local:playback-rate", "sprout-review-v1", `sprout:libraries:${user}`];
      for (const name of kept) window.localStorage.setItem(name, "1");
      values.setLearner(user);
      values.setItem(key, "detailed");
      values.setLearner(next);
      if (where === "the shell") expect(sent().at(-1)).toEqual({ type: "storage.remove", key });
      expect(bridge?.records?.getItem(key) ?? null).toBeNull();
      expect(values.getItem(key)).toBeNull();
      values.setItem(key, "late");
      expect(Object.keys(window.localStorage).sort()).toEqual(kept.sort());
    },
  );

  test("removes them again when a reload brings back the first boot data", () => {
    const { values, bridge, sent } = visit({ [key]: "detailed" }, next);
    expect([values.getItem(key), bridge.records?.getItem(key)]).toEqual([null, null]);
    expect(sent()).toEqual([{ type: "storage.remove", key }]);
  });
});

describe.each([
  ["blocked", { get: () => { throw new DOMException("denied", "SecurityError"); } }],
  ["missing", { get: () => undefined }],
])("a %s localStorage", (_name, access) => {
  beforeEach(() => {
    const page = Object.create(window) as Window;
    Object.defineProperty(page, "localStorage", access);
    vi.stubGlobal("window", page);
  });

  test("leaves the shell's copy in use", () => {
    const { values, sent } = visit({ [key]: "simple" });
    expect(values.getItem(key)).toBe("simple");
    values.setItem(key, "detailed");
    expect(values.getItem(key)).toBe("detailed");
    values.removeItem(key);
    expect(values.getItem(key)).toBeNull();
    expect(sent().map(({ type }) => type)).toEqual(["storage.set", "storage.remove"]);
  });

  test("holds nothing in a browser and never throws", () => {
    const values = browser();
    values.setLearner(user);
    values.setItem(key, "detailed");
    expect(values.getItem(key)).toBeNull();
    values.removeItem(key);
    values.setLearner(null);
  });
});
