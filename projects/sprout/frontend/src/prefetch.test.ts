import { afterEach, describe, expect, test, vi } from "vitest";
import { fridgeApi, type FridgeLibraryItem } from "./api";
import { clearFridgeDataCache } from "./fridgeData";
import { asCourse, courseModel } from "./original/courses";
import { prefetchBatches, prefetchUpcomingLessons } from "./prefetch";

const video = (id: string, fridgeLabel?: string) => ({
  id,
  mediaId: id,
  title: id,
  seconds: 60,
  bytes: 1,
  fridgePath: `videos/${id}.mp4`,
  fridgeLabel,
  thumbPath: `thumbs/${id}.jpg`,
});

const course = asCourse({
  id: "course",
  rank: 0,
  title: "Course",
  fridgeLabel: "course-videos",
  lessons: [
    { id: "l1", title: "1. One", order: 1, available: true, videos: [video("one")] },
    {
      id: "l2",
      title: "2. Two",
      order: 2,
      available: true,
      videos: [video("two-a"), video("two-b", "extra-videos")],
      pdfs: [{ id: "two", title: "Two", kind: "guide", pages: 1, bytes: 1, fridgePath: "pdfs/two.pdf" }],
    },
    { id: "l3", title: "3. Three", order: 3, available: false, videos: [video("three")] },
    { id: "l4", title: "4. Four", order: 4, available: true, videos: [video("four")] },
    { id: "l5", title: "5. Five", order: 5, available: true, videos: [video("five")] },
    { id: "l6", title: "6. Six", order: 6, available: true, videos: [video("six")] },
  ],
});

const modelWith = (...done: string[]) =>
  courseModel(course, { done: new Set(done), touchedAt: new Map() });
const pathsOf = (batches: ReturnType<typeof prefetchBatches>) => batches.flatMap((batch) => batch.paths);

afterEach(() => {
  clearFridgeDataCache();
  vi.restoreAllMocks();
});

describe("course prefetch", () => {
  test("covers the next lesson and the two open lessons after it, grouped by library", () => {
    expect(prefetchBatches(modelWith("l1"))).toEqual([
      { label: "course-videos", paths: ["videos/two-a.mp4"] },
      { label: "extra-videos", paths: ["videos/two-b.mp4"] },
      { label: "sprout-pdfs", paths: ["pdfs/two.pdf"] },
      { label: "course-videos", paths: ["videos/four.mp4"] },
      { label: "course-videos", paths: ["videos/five.mp4"] },
    ]);
  });

  test("starts at the open lesson and skips finished ones", () => {
    const openLesson = course.lessons.find((lesson) => lesson.id === "l4");
    expect(pathsOf(prefetchBatches(modelWith("l1", "l5"), openLesson))).toEqual([
      "videos/four.mp4",
      "videos/six.mp4",
    ]);
  });

  test("has nothing to fetch once every open lesson is done", () => {
    expect(prefetchBatches(modelWith("l1", "l2", "l4", "l5", "l6"))).toEqual([]);
  });

  test("sends each file once per session and retries only what failed", async () => {
    const libraries = new Map(
      ["course-videos", "extra-videos", "sprout-pdfs"].map((label) => [
        label,
        { library_id: label, label } as FridgeLibraryItem,
      ]),
    );
    const warm = vi.spyOn(fridgeApi, "warm").mockImplementation(async (libraryId) => {
      if (libraryId === "sprout-pdfs") throw new Error("offline");
      return { items: [] } as unknown as Awaited<ReturnType<typeof fridgeApi.warm>>;
    });
    const signal = new AbortController().signal;

    await prefetchUpcomingLessons(modelWith("l1"), libraries, signal);
    expect(warm).toHaveBeenCalledTimes(5);

    warm.mockClear();
    await prefetchUpcomingLessons(modelWith("l1", "l2"), libraries, signal);
    expect(warm.mock.calls).toEqual([["course-videos", ["videos/six.mp4"]]]);

    warm.mockClear();
    await prefetchUpcomingLessons(modelWith("l1"), libraries, signal);
    expect(warm.mock.calls).toEqual([["sprout-pdfs", ["pdfs/two.pdf"]]]);
  });
});
