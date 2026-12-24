import type {
  KnownWord,
  KnownWordInput,
  SavedLine,
  SavedWord,
  SavedWordPatch,
  SaveLineInput,
  SaveWordInput,
} from "../../../src/contracts/words.ts";
import { api } from "../api";

const base = "/api/sprout";
const line = (clipId: string, lineId: string) =>
  `${base}/saved-lines/${encodeURIComponent(clipId)}/${encodeURIComponent(lineId)}`;

export const wordsApi = {
  list: () => api<{ words: SavedWord[]; known: KnownWord[]; lines: SavedLine[] }>(`${base}/words`),
  save: (input: SaveWordInput) => api<SavedWord>(`${base}/words`, { method: "POST", body: JSON.stringify(input) }),
  update: (cardId: string, patch: SavedWordPatch) =>
    api<SavedWord>(`${base}/words/${encodeURIComponent(cardId)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  setKnown: (input: KnownWordInput) =>
    api<{ known: KnownWord | null }>(`${base}/known-words`, { method: "PUT", body: JSON.stringify(input) }),
  saveLine: (input: SaveLineInput) => api<SavedLine>(`${base}/saved-lines`, { method: "POST", body: JSON.stringify(input) }),
  deleteLine: (clipId: string, lineId: string) => api<{ deleted: boolean }>(line(clipId, lineId), { method: "DELETE" }),
};
