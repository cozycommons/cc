import type { AsrScore } from "../../../src/contracts/speech.ts";
import { api } from "../api";

const base = "/api/sprout/speech";

export const speechApi = {
  status: () => api<{ online: boolean }>(`${base}/status`),
  score: (frame: Uint8Array<ArrayBuffer>, signal?: AbortSignal) =>
    api<AsrScore>(`${base}/score`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: frame,
      signal,
    }),
};
