import { SeenBiteInput, type RecentBite } from "../contracts/table.ts";
import { json, type SproutStorage, type SqlRow } from "../storage";
import { parseBody, type RouteHandler } from "./context";

/** Forty days of three bites a day. Anything older counts as unseen. */
const RECENT_BITES = 120;

export function recentBites(storage: SproutStorage): RecentBite[] {
  return storage.query<RecentBite & SqlRow>(
    "SELECT bite_id AS id, MAX(day) AS day FROM bite_history GROUP BY bite_id ORDER BY MAX(day) DESC, bite_id LIMIT ?",
    RECENT_BITES,
  );
}

export const biteRoutes: RouteHandler = async ({ request, path, method, storage, now }) => {
  if (path !== "/api/sprout/bites/seen" || method !== "POST") return null;
  const { bite_id, lane, day, feedback } = await parseBody(request, SeenBiteInput);
  storage.query(
    `INSERT INTO bite_history (bite_id, day, lane, feedback, seen_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(bite_id, day) DO UPDATE SET feedback = COALESCE(excluded.feedback, feedback)`,
    bite_id,
    day,
    lane,
    feedback ?? null,
    new Date(now()).toISOString(),
  );
  return json({ bite_id, day, feedback: feedback ?? null });
};
