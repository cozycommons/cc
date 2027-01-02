import { action, defineApp } from "@cozy/app";
import { z } from "zod";
import { DISTANCES, MAX_REPS, fastestPossible } from "./sprints.ts";

export interface Checkin { session_id: string; moment: "after" | "morning"; level: number; at: string }
export interface Rep { session_id: string; n: number; distance: number; goal: string; started_at: string; ms: number }

const session = z.uuid();
const number = z.number().int().min(1).max(MAX_REPS);

export default defineApp({
  name: "run",
  scope: "singleton",
  schema: `
    CREATE TABLE reps (
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      n INTEGER NOT NULL,
      distance INTEGER NOT NULL,
      goal TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ms INTEGER NOT NULL,
      PRIMARY KEY (user_id, session_id, n)
    );
    CREATE INDEX reps_by_time ON reps (user_id, started_at);
    CREATE TABLE checkins (
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      moment TEXT NOT NULL,
      level INTEGER NOT NULL,
      at TEXT NOT NULL,
      PRIMARY KEY (user_id, session_id, moment)
    );
  `,
  actions: {
    // The phone may send a rep again after losing its connection, so the same rep replaces itself.
    saveRep: action({
      input: z.strictObject({
        session_id: session,
        n: number,
        distance: z.literal(DISTANCES),
        goal: z.enum(["faster", "fitter"]),
        started_at: z.iso.datetime(),
        ms: z.number().int().max(600_000),
      }).refine((rep) => rep.ms >= fastestPossible(rep.distance)),
      run({ db, user }, rep) {
        db.query(
          `INSERT INTO reps (user_id, session_id, n, distance, goal, started_at, ms) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (user_id, session_id, n) DO UPDATE SET ms = excluded.ms`,
          user.id, rep.session_id, rep.n, rep.distance, rep.goal, rep.started_at, rep.ms,
        );
        return { saved: true };
      },
    }),
    deleteRep: action({
      input: z.strictObject({ session_id: session, n: number }),
      run({ db, user }, { session_id, n }) {
        db.query("DELETE FROM reps WHERE user_id = ? AND session_id = ? AND n = ?", user.id, session_id, n);
        return { deleted: true };
      },
    }),
    // After a run, level is the worst calf or foot pain: 0, 1 (1 to 2 of 10), 2 (3 to 4) or 3 (5 or more).
    // The next morning it is 0 for back to normal and 1 for worse than before the run.
    saveCheckin: action({
      input: z.strictObject({ session_id: session, moment: z.enum(["after", "morning"]), level: z.number().int().min(0).max(3), at: z.iso.datetime() }),
      run({ db, user }, { session_id, moment, level, at }) {
        db.query(
          `INSERT INTO checkins (user_id, session_id, moment, level, at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (user_id, session_id, moment) DO UPDATE SET level = excluded.level, at = excluded.at`,
          user.id, session_id, moment, level, at,
        );
        return { saved: true };
      },
    }),
    history: action({
      input: z.strictObject({}),
      run({ db, user }) {
        return {
          reps: db.query<Rep & Record<string, string | number>>(
            `SELECT session_id, n, distance, goal, started_at, ms FROM reps
             WHERE user_id = ? ORDER BY started_at DESC, n LIMIT 400`, user.id,
          ).toArray() as Rep[],
          checkins: db.query<Checkin & Record<string, string | number>>(
            "SELECT session_id, moment, level, at FROM checkins WHERE user_id = ? ORDER BY at DESC LIMIT 20", user.id,
          ).toArray() as Checkin[],
          bests: db.query<{ distance: number; ms: number }>(
            "SELECT distance, MIN(ms) AS ms FROM reps WHERE user_id = ? GROUP BY distance", user.id,
          ).toArray(),
        };
      },
    }),
  },
});
