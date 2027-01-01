import type { ReviewExtras } from "../../../src/contracts/words.ts";
import { api, type EarCard } from "../api";

export const reviewCard = (card_id: string, rating: 1 | 2 | 3 | 4, extras: ReviewExtras) =>
  api<{ card: EarCard; interval_days: number }>("/api/sprout/words/review", {
    method: "POST",
    body: JSON.stringify({ card_id, rating, ...extras }),
  });
