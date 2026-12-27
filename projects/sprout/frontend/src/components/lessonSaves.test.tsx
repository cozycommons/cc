import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { FridgeLibraryItem } from "../api";
import { loadDoneSet } from "../courseProgress";
import { clearFridgeDataCache } from "../fridgeData";
import { learnerStorage } from "../learnerStorage";
import { CoursesView } from "./CoursesView";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

type Save = { done: boolean; finish: () => void; fail: () => void };

let container: HTMLDivElement;
let root: Root;
let saves: Save[];

const library = (label: string, id: string): FridgeLibraryItem => ({
  library_id: id,
  label,
  kind: "media",
  entry: "",
  app: "sprout",
  member_count: 1,
  bytes: 1,
  published_at: "2026-12-20T00:00:00Z",
});
const libraries = [library("sprout-catalog", "lib-cat"), library("sprout-cantonese-basics", "lib-vid")];
const target = { lessonId: "tea" };
const nothingDone: string[] = [];

const catalog = {
  version: 2,
  courses: [
    {
      id: "basics",
      rank: 0,
      title: "Basics",
      fridgeLabel: "sprout-cantonese-basics",
      lessons: [
        {
          id: "tea",
          title: "Morning tea",
          order: 0,
          week: 0,
          sourceModule: "Week 1",
          available: true,
          videos: [
            { id: "v", mediaId: "m", title: "Morning tea", seconds: 120, bytes: 1, fridgePath: "videos/tea.mp4", thumbPath: "" },
          ],
          pdfs: [],
        },
      ],
    },
  ],
};

const save = (_lesson: string, _course: string, done: boolean) =>
  new Promise<void>((resolve, reject) => {
    saves.push({ done, finish: resolve, fail: () => reject(new Error("busy")) });
  });

const show = (userId: string, completed = nothingDone) =>
  act(async () =>
    root.render(
      <CoursesView
        lane="cantonese"
        libraries={libraries}
        userId={userId}
        completedLessons={completed}
        target={target}
        onToggleLessonDone={save}
        onShadow={vi.fn()}
        onJumpSpeak={vi.fn()}
      />,
    ),
  );

const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
const tap = (label: string) =>
  act(async () => {
    expect(button(label), label).toBeTruthy();
    button(label)?.click();
  });
const sent = () => saves.map((entry) => entry.done);

beforeEach(async () => {
  window.localStorage.clear();
  learnerStorage.setLearner("ann");
  clearFridgeDataCache();
  saves = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/catalog.json")) return Response.json(catalog);
      if (url.endsWith("/ticket")) return Response.json({ base_url: "https://files.example/", expires_at: "2099-01-01T00:00:00Z" });
      return Response.json({ members: [], next: null, items: [] });
    }),
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await show("ann");
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

test("quick taps on one lesson are saved one at a time, ending on the last", async () => {
  await tap("Mark done");
  await tap("Completed");
  expect(sent()).toEqual([true]);

  await act(async () => saves[0].finish());
  expect(sent()).toEqual([true, false]);

  await show("ann", ["tea"]);
  expect(button("Mark done")).toBeTruthy();

  await act(async () => saves[1].finish());
  await show("ann", []);
  expect(button("Mark done")).toBeTruthy();
  expect(sent()).toEqual([true, false]);
});

test("a late failure does not undo a newer tap", async () => {
  await tap("Mark done");
  await tap("Completed");
  await tap("Mark done");
  await act(async () => saves[0].fail());
  expect(sent()).toEqual([true, true]);
  expect(button("Completed")).toBeTruthy();

  await act(async () => saves[1].finish());
  expect(button("Completed")).toBeTruthy();
  expect([...loadDoneSet("ann")]).toEqual(["tea"]);
});

test("when the newest tap fails too, the lesson goes back to what was saved", async () => {
  await tap("Mark done");
  await tap("Completed");
  await act(async () => saves[0].finish());
  await act(async () => saves[1].fail());
  expect(button("Completed")).toBeTruthy();
  expect([...loadDoneSet("ann")]).toEqual(["tea"]);
});

test("leaving Courses and coming back keeps one save running at a time", async () => {
  await tap("Mark done");
  await act(async () => root.render(null));
  await show("ann");
  expect(button("Completed")).toBeTruthy();

  await tap("Completed");
  expect(sent()).toEqual([true]);
  await act(async () => saves[0].finish());
  expect(sent()).toEqual([true, false]);
  await act(async () => saves[1].fail());
  expect(button("Completed")).toBeTruthy();
});

test("a save that fails after switching accounts leaves the new account alone", async () => {
  await tap("Mark done");
  await show("ben", ["tea"]);
  await act(async () => saves[0].fail());
  expect(button("Completed")).toBeTruthy();
  expect([...loadDoneSet("ann")]).toEqual([]);
});
