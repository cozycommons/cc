import { CURRICULUM_FILE, CurriculumManifest } from "../../../src/contracts/curriculum.ts";
import type { FridgeLibraryItem } from "../api";
import { fetchFridgeJson } from "../fridgeData";
import { heldJson, holdJson, keptJson, lastGoodId } from "../fridgeKeep";

export interface LoadedCurriculum {
  curriculum: CurriculumManifest;
  /** The newest package did not load, so this is the last one that did. */
  stale: boolean;
}

const LIMITS = { maxAttempts: 6, maxMs: 20_000 };

/** A package is checked before it is kept, so a broken one never replaces a working copy. Rejects when there is neither. */
export async function loadCurriculum({ library_id, label }: Pick<FridgeLibraryItem, "library_id" | "label">): Promise<LoadedCurriculum> {
  try {
    const kept = await keptJson(library_id, CURRICULUM_FILE, async () =>
      CurriculumManifest.parse((await fetchFridgeJson<unknown>(library_id, CURRICULUM_FILE, LIMITS)).data));
    const curriculum = CurriculumManifest.parse(kept);
    await holdJson(lastGoodId(label), CURRICULUM_FILE, curriculum);
    return { curriculum, stale: false };
  } catch (error) {
    const last = CurriculumManifest.safeParse(await heldJson(lastGoodId(label), CURRICULUM_FILE));
    if (last.success) return { curriculum: last.data, stale: true };
    throw error;
  }
}

type Step = CurriculumManifest["lessons"][number]["steps"][number];
export type Screen =
  | { kind: "phrases"; pack: CurriculumManifest["phrasePacks"][number] }
  | { kind: "dialogue"; dialogue: CurriculumManifest["dialogues"][number] }
  | { kind: "roleplay"; roleplay: CurriculumManifest["roleplays"][number] };

function screenOf(curriculum: CurriculumManifest, { kind, ref }: Step): Screen[] {
  const find = <T extends { id: string }>(items: readonly T[]) => items.filter((item) => item.id === ref);
  if (kind === "phrases") return find(curriculum.phrasePacks).map((pack) => ({ kind, pack }));
  if (kind === "dialogue") return find(curriculum.dialogues).map((dialogue) => ({ kind, dialogue }));
  return find(curriculum.roleplays).map((roleplay) => ({ kind, roleplay }));
}

/** What a lesson shows, in order. Any client can draw a lesson from this. */
export const screensOf = (curriculum: CurriculumManifest, lessonId: string): Screen[] =>
  curriculum.lessons.find(({ id }) => id === lessonId)?.steps.flatMap((step) => screenOf(curriculum, step)) ?? [];
