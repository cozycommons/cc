import { z } from "zod";
import { CURRICULUM_FILE, CurriculumManifest } from "../../../src/contracts/curriculum.ts";
import type { FridgeLibraryItem } from "../api";
import { fetchFridgeJson } from "../fridgeData";
import { heldJson, holdJson, keepTurn, keptJson, lastGoodId } from "../fridgeKeep";

export interface LoadedCurriculum {
  curriculum: CurriculumManifest;
  /** The library this package came from, which has its audio. */
  libraryId: string;
  /** The newest package did not load, so this is the last one that did. */
  stale: boolean;
}

const LIMITS = { maxAttempts: 6, maxMs: 20_000 };
const LastGood = z.object({ libraryId: z.string().min(1), curriculum: CurriculumManifest });

/** A package is checked before it is kept, so a broken one never replaces the learner's working copy. Rejects when there is neither. */
export async function loadCurriculum(
  { library_id: libraryId, label }: Pick<FridgeLibraryItem, "library_id" | "label">,
  userId: string | null,
): Promise<LoadedCurriculum> {
  const lastGood = userId === null ? null : lastGoodId(userId, label);
  const turn = keepTurn;
  try {
    const kept = await keptJson(libraryId, CURRICULUM_FILE, async () =>
      CurriculumManifest.parse((await fetchFridgeJson<unknown>(libraryId, CURRICULUM_FILE, LIMITS)).data));
    const curriculum = CurriculumManifest.parse(kept);
    if (lastGood) await holdJson(lastGood, CURRICULUM_FILE, { libraryId, curriculum }, turn);
    return { curriculum, libraryId, stale: false };
  } catch (error) {
    const last = LastGood.safeParse(lastGood && (await heldJson(lastGood, CURRICULUM_FILE)));
    if (last.success) return { ...last.data, stale: true };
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
  return kind === "dialogue" ? find(curriculum.dialogues).map((dialogue) => ({ kind, dialogue })) : find(curriculum.roleplays).map((roleplay) => ({ kind, roleplay }));
}

/** What a lesson shows, in order. Any client can draw a lesson from this. */
export const screensOf = (curriculum: CurriculumManifest, lessonId: string): Screen[] =>
  curriculum.lessons.find(({ id }) => id === lessonId)?.steps.flatMap((step) => screenOf(curriculum, step)) ?? [];
