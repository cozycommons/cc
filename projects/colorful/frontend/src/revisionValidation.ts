import { validateRecipeV1 } from '../../src/core/recipeV1.ts';
import type { RecipeRevision, StoredRecipe } from './bridgeTypes.ts';

export type RevisionValidationResult =
  | { readonly ok: true; readonly revision: RecipeRevision }
  | { readonly ok: false; readonly reason: string };

export function validateRecipeRevision(
  raw: unknown,
  expectedRecipeId?: string,
): RevisionValidationResult {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, reason: 'Revision entry is not an object.' };
  }
  const entry = raw as Record<string, unknown>;
  const revisionNumber = entry.revisionNumber;
  if (
    typeof revisionNumber !== 'number' ||
    !Number.isInteger(revisionNumber) ||
    revisionNumber < 1
  ) {
    return { ok: false, reason: 'Revision is missing a valid revision number.' };
  }
  const createdAt = entry.createdAt;
  if (typeof createdAt !== 'string' || createdAt.length === 0) {
    return { ok: false, reason: 'Revision is missing a valid timestamp.' };
  }
  const rawNote = entry.note;
  if (rawNote !== undefined && typeof rawNote !== 'string') {
    return { ok: false, reason: 'Revision note must be a string.' };
  }
  if (
    expectedRecipeId !== undefined &&
    entry.recipeId !== undefined &&
    entry.recipeId !== expectedRecipeId
  ) {
    return { ok: false, reason: 'Revision does not belong to the selected recipe.' };
  }

  const checked = validateRecipeV1(entry.recipe);
  if (!checked.ok) {
    return { ok: false, reason: checked.errors.join('; ') };
  }
  if (expectedRecipeId !== undefined && checked.recipe.id !== expectedRecipeId) {
    return { ok: false, reason: 'Revision recipe ID does not match the selected recipe.' };
  }

  const id =
    typeof entry.id === 'string' && entry.id.length > 0
      ? entry.id
      : `${checked.recipe.id}-${revisionNumber}`;

  return {
    ok: true,
    revision: {
      id,
      recipeId: checked.recipe.id,
      revisionNumber,
      fingerprint: checked.fingerprint,
      note: rawNote ?? '',
      recipe: checked.recipe,
      createdAt,
    },
  };
}

export function sanitizeRecipeRevisions(
  rawList: unknown,
  expectedRecipeId?: string,
): { readonly revisions: readonly RecipeRevision[]; readonly skippedCount: number } {
  if (!Array.isArray(rawList)) {
    return { revisions: [], skippedCount: 0 };
  }
  const revisions: RecipeRevision[] = [];
  let skippedCount = 0;
  for (const item of rawList) {
    const checked = validateRecipeRevision(item, expectedRecipeId);
    if (checked.ok) {
      revisions.push(checked.revision);
    } else {
      skippedCount += 1;
    }
  }
  return { revisions, skippedCount };
}

export function sanitizeStoredRecipe(raw: unknown): StoredRecipe | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const entry = raw as Record<string, unknown>;
  const checked = validateRecipeV1(entry.recipe);
  if (!checked.ok) return null;
  const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : checked.recipe.id;
  if (id !== checked.recipe.id) return null;
  const source = entry.source;
  if (source !== 'starter' && source !== 'user' && source !== 'local') return null;
  const revisionCount =
    typeof entry.revisionCount === 'number' &&
    Number.isInteger(entry.revisionCount) &&
    entry.revisionCount >= 1
      ? entry.revisionCount
      : 1;
  const createdAt = typeof entry.createdAt === 'string' ? entry.createdAt : '';
  const updatedAt = typeof entry.updatedAt === 'string' ? entry.updatedAt : createdAt;
  const shareToken = typeof entry.shareToken === 'string' ? entry.shareToken : null;

  return {
    id,
    recipe: checked.recipe,
    fingerprint: checked.fingerprint,
    source,
    revisionCount,
    shareToken,
    createdAt,
    updatedAt,
  };
}

export function sanitizeStoredRecipes(rawList: unknown): readonly StoredRecipe[] {
  if (!Array.isArray(rawList)) return [];
  const valid: StoredRecipe[] = [];
  for (const item of rawList) {
    const checked = sanitizeStoredRecipe(item);
    if (checked) valid.push(checked);
  }
  return valid;
}
