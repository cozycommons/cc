import type { FridgeLibraryItem } from "./api";
import { prefetchFridgeFiles } from "./fridgeData";
import type { Course, CourseModel, Lesson } from "./original/courses";

const PREFETCH_LESSONS = 3;

export interface PrefetchBatch {
  label: string;
  paths: string[];
}

function lessonBatches(course: Course, lesson: Lesson): PrefetchBatch[] {
  const byLabel = new Map<string, string[]>();
  const add = (label: string, path: string) => {
    if (path) byLabel.set(label, [...(byLabel.get(label) ?? []), path]);
  };
  for (const video of lesson.videos) add(video.fridgeLabel ?? course.fridgeLabel, video.fridgePath);
  for (const pdf of lesson.pdfs ?? []) add(course.pdfLabel || "sprout-pdfs", pdf.fridgePath);
  if (lesson.drill) add(lesson.drill.fridgeLabel, lesson.drill.fridgePath);
  return [...byLabel].map(([label, paths]) => ({ label, paths }));
}

export function prefetchBatches(model: CourseModel, openLesson?: Lesson | null): PrefetchBatch[] {
  const start = openLesson ?? model.next;
  if (!start) return [];
  const order = model.stops.flatMap((stop) => stop.lessons);
  const upcoming = order
    .slice(order.findIndex((lesson) => lesson.id === start.id) + 1)
    .filter((lesson) => lesson.available && !model.done.get(lesson.id));
  return [start, ...upcoming]
    .map((lesson) => lessonBatches(model.course, lesson))
    .filter((batches) => batches.length > 0)
    .slice(0, PREFETCH_LESSONS)
    .flat();
}

export async function prefetchUpcomingLessons(
  model: CourseModel,
  libsByLabel: ReadonlyMap<string, FridgeLibraryItem>,
  signal: AbortSignal,
  openLesson?: Lesson | null,
): Promise<void> {
  for (const batch of prefetchBatches(model, openLesson)) {
    if (signal.aborted) return;
    const library = libsByLabel.get(batch.label);
    if (library) await prefetchFridgeFiles(library.library_id, batch.paths);
  }
}
