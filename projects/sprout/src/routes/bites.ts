import { SeenBiteInput, type RecentBite } from "../contracts/table.ts";
import { Lane } from "../contracts/watch.ts";
import { json, type SproutStorage, type SqlRow } from "../storage";
import { parseBody, type RouteHandler } from "./context";
import { LockBitesInput } from "./table";

/** Forty days of three bites a day. Anything older counts as unseen. */
const RECENT_BITES = 120;

export function recentBites(storage: SproutStorage, userId: string): RecentBite[] {
  return storage.query<RecentBite & SqlRow>(
    "SELECT bite_id AS id, MAX(day) AS day FROM bite_history WHERE user_id = ? GROUP BY bite_id ORDER BY MAX(day) DESC, bite_id LIMIT ?",
    userId,
    RECENT_BITES,
  );
}

const SoloDayInput = LockBitesInput.extend({ lane: Lane });

export const biteRoutes: RouteHandler = async ({ request, path, method, userId, storage, now }) => {
  if (path === "/api/sprout/bites/day" && method === "POST") {
    const { lane, day, bites } = await parseBody(request, SoloDayInput);
    // The first device to ask picks the day's bites, as in a family. Every other device gets the same ones.
    storage.query("INSERT OR IGNORE INTO solo_days (user_id, lane, day, bites) VALUES (?, ?, ?, ?)", userId, lane, day, JSON.stringify(bites));
    const [kept] = storage.query<{ bites: string }>("SELECT bites FROM solo_days WHERE user_id = ? AND lane = ? AND day = ?", userId, lane, day);
    return json({ bites: JSON.parse(kept.bites) as unknown });
  }
  if (path !== "/api/sprout/bites/seen" || method !== "POST") return null;
  const { bite_id, lane, day, feedback } = await parseBody(request, SeenBiteInput);
  storage.query(
    `INSERT INTO bite_history (user_id, bite_id, day, lane, feedback, seen_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, bite_id, day) DO UPDATE SET feedback = COALESCE(excluded.feedback, feedback)`,
    userId, bite_id, day, lane, feedback ?? null, new Date(now()).toISOString(),
  );
  return json({ bite_id, day, feedback: feedback ?? null });
};
