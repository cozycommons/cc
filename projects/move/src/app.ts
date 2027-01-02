import { action, defineApp } from "@cozy/app";
import { z } from "zod";
import {
  type Activity,
  type ActivityKind,
  type Footwear,
  type Mode,
  type MorningLog,
  TISSUE_SITES,
  type TissueSite,
  computeLedgers,
  evaluateReadiness,
} from "./readiness.ts";
import { DISTANCES, MAX_REPS, fastestPossible } from "./sprints.ts";
import { type ExerciseSpec, STARTER_TEMPLATES, type WorkoutTemplate } from "./workouts.ts";

export interface Checkin { session_id: string; moment: "after" | "morning"; level: number; at: string }
export interface Rep { session_id: string; n: number; distance: number; goal: string; started_at: string; ms: number }
export interface SharingSettings { display_name: string; visibility: "private" | "commons"; share_symptoms: boolean }
export interface ObservedAthlete {
  owner_id: string;
  display_name: string;
  mode: Mode;
  share_symptoms: boolean;
  ledgers: ReturnType<typeof computeLedgers>;
  recent_activities: Array<Pick<Activity, "id" | "date" | "at" | "kind" | "title" | "minutes" | "distance_m" | "footwear" | "down_climbed" | "heavy_calves" | "rpe"> & { max_pain?: number; pain_site?: Activity["pain_site"]; notes?: string }>;
  templates: WorkoutTemplate[];
}

const session = z.uuid();
const number = z.number().int().min(1).max(MAX_REPS);
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const score = z.number().int().min(0).max(10);
const safeHttpsUrl = z.string().url().refine((u) => u.startsWith("https://"), "Must use https://");

const exerciseSchema = z.strictObject({
  id: z.string().min(1).max(60),
  name: z.string().min(1).max(100),
  sets: z.string().min(1).max(20),
  reps: z.string().min(1).max(30),
  cue: z.string().max(300),
  tag: z.enum(["strength", "tendon", "hamstring", "climber", "spring", "mobility"]),
  video_url: safeHttpsUrl.optional(),
  insertional_swap: z.string().max(160).optional(),
  climb_tired_swap: z.string().max(160).optional(),
});

interface MorningRow extends Record<string, string | number | null> {
  date: string;
  achilles: number;
  heel: number;
  foot: number;
  shin: number;
  knee: number;
  fingers: number;
  elbows: number;
  shoulders: number;
  sleep_hours: number | null;
  bone_focal: number;
  rest_night_pain: number;
  limp_or_pop: number;
  finger_pulley_sharp: number;
  mode: string;
}

interface ActivityRow extends Record<string, string | number | null> {
  id: string;
  date: string;
  at: string;
  kind: string;
  title: string;
  minutes: number;
  distance_m: number;
  footwear: string;
  down_climbed: number;
  heavy_calves: number;
  max_pain: number;
  pain_site: string;
  gait_changed: number;
  rpe: number;
  notes: string;
}

interface TemplateRow extends Record<string, string | number | null> {
  id: string;
  name: string;
  minutes: number;
  summary: string;
  exercises_json: string;
}

interface SharingRow extends Record<string, string | number | null> {
  user_id: string;
  display_name: string;
  visibility: string;
  share_symptoms: number;
}

function toMorning(row: MorningRow): MorningLog {
  return {
    date: row.date,
    achilles: row.achilles,
    heel: row.heel,
    foot: row.foot,
    shin: row.shin,
    knee: row.knee,
    fingers: row.fingers,
    elbows: row.elbows,
    shoulders: row.shoulders,
    sleep_hours: row.sleep_hours,
    bone_focal: Boolean(row.bone_focal),
    rest_night_pain: Boolean(row.rest_night_pain),
    limp_or_pop: Boolean(row.limp_or_pop),
    finger_pulley_sharp: Boolean(row.finger_pulley_sharp),
    mode: row.mode as Mode,
  };
}

function toActivity(row: ActivityRow): Activity {
  return {
    id: row.id,
    date: row.date,
    at: row.at,
    kind: row.kind as ActivityKind,
    title: row.title,
    minutes: row.minutes,
    distance_m: row.distance_m,
    footwear: row.footwear as Footwear,
    down_climbed: Boolean(row.down_climbed),
    heavy_calves: Boolean(row.heavy_calves),
    max_pain: row.max_pain,
    pain_site: row.pain_site as Activity["pain_site"],
    gait_changed: Boolean(row.gait_changed),
    rpe: row.rpe,
    notes: row.notes,
  };
}

function toTemplate(row: TemplateRow): WorkoutTemplate {
  return {
    id: row.id,
    name: row.name,
    minutes: row.minutes,
    summary: row.summary,
    exercises: JSON.parse(row.exercises_json) as ExerciseSpec[],
  };
}

type Db = { query: <T extends Record<string, SqlStorageValue>>(sql: string, ...args: SqlStorageValue[]) => { toArray: () => T[] } };

function loadMornings(db: Db, userId: string): MorningLog[] {
  return db
    .query<MorningRow>(
      `SELECT date, achilles, heel, foot, shin, knee, fingers, elbows, shoulders, sleep_hours,
              bone_focal, rest_night_pain, limp_or_pop, finger_pulley_sharp, mode
       FROM morning_logs WHERE user_id = ? ORDER BY date DESC LIMIT 60`,
      userId,
    )
    .toArray()
    .map(toMorning);
}

function loadActivities(db: Db, userId: string, limit = 120): Activity[] {
  return db
    .query<ActivityRow>(
      `SELECT id, date, at, kind, title, minutes, distance_m, footwear, down_climbed, heavy_calves,
              max_pain, pain_site, gait_changed, rpe, notes
       FROM activities WHERE user_id = ? ORDER BY at DESC LIMIT ?`,
      userId,
      limit,
    )
    .toArray()
    .map(toActivity);
}

function loadTemplates(db: Db, userId: string): WorkoutTemplate[] {
  return db
    .query<TemplateRow>(
      "SELECT id, name, minutes, summary, exercises_json FROM templates WHERE user_id = ? ORDER BY updated_at DESC",
      userId,
    )
    .toArray()
    .map(toTemplate);
}

function loadSharing(db: Db, userId: string): SharingSettings {
  const row = db
    .query<SharingRow>("SELECT user_id, display_name, visibility, share_symptoms FROM sharing WHERE user_id = ?", userId)
    .toArray()[0];
  if (!row) return { display_name: "", visibility: "private", share_symptoms: false };
  return {
    display_name: row.display_name,
    visibility: row.visibility === "commons" ? "commons" : "private",
    share_symptoms: Boolean(row.share_symptoms),
  };
}

export default defineApp({
  name: "move",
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
    CREATE TABLE morning_logs (
      user_id TEXT NOT NULL,
      date TEXT NOT NULL,
      achilles INTEGER NOT NULL,
      heel INTEGER NOT NULL,
      foot INTEGER NOT NULL,
      shin INTEGER NOT NULL,
      knee INTEGER NOT NULL,
      fingers INTEGER NOT NULL,
      elbows INTEGER NOT NULL,
      shoulders INTEGER NOT NULL,
      sleep_hours REAL,
      bone_focal INTEGER NOT NULL DEFAULT 0,
      rest_night_pain INTEGER NOT NULL DEFAULT 0,
      limp_or_pop INTEGER NOT NULL DEFAULT 0,
      finger_pulley_sharp INTEGER NOT NULL DEFAULT 0,
      mode TEXT NOT NULL,
      PRIMARY KEY (user_id, date)
    );
    CREATE TABLE activities (
      user_id TEXT NOT NULL,
      id TEXT NOT NULL,
      date TEXT NOT NULL,
      at TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      minutes INTEGER NOT NULL,
      distance_m INTEGER NOT NULL DEFAULT 0,
      footwear TEXT NOT NULL,
      down_climbed INTEGER NOT NULL DEFAULT 1,
      heavy_calves INTEGER NOT NULL DEFAULT 0,
      max_pain INTEGER NOT NULL DEFAULT 0,
      pain_site TEXT NOT NULL DEFAULT 'none',
      gait_changed INTEGER NOT NULL DEFAULT 0,
      rpe INTEGER NOT NULL DEFAULT 5,
      notes TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX activities_by_time ON activities (user_id, at);
    CREATE TABLE templates (
      user_id TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      minutes INTEGER NOT NULL,
      summary TEXT NOT NULL,
      exercises_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, id)
    );
    CREATE TABLE sharing (
      user_id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      visibility TEXT NOT NULL DEFAULT 'private',
      share_symptoms INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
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
    saveMorning: action({
      input: z.strictObject({
        date: ymd,
        achilles: score,
        heel: score,
        foot: score,
        shin: score,
        knee: score,
        fingers: score,
        elbows: score,
        shoulders: score,
        sleep_hours: z.number().min(0).max(16).nullable(),
        bone_focal: z.boolean(),
        rest_night_pain: z.boolean(),
        limp_or_pop: z.boolean(),
        finger_pulley_sharp: z.boolean(),
      }),
      run({ db, user }, input) {
        const existing = loadMornings(db, user.id).filter((l) => l.date !== input.date);
        const activities = loadActivities(db, user.id);
        const nowIso = `${input.date}T12:00:00.000Z`;
        const readiness = evaluateReadiness([input, ...existing], activities, nowIso);
        db.query(
          `INSERT INTO morning_logs (
            user_id, date, achilles, heel, foot, shin, knee, fingers, elbows, shoulders,
            sleep_hours, bone_focal, rest_night_pain, limp_or_pop, finger_pulley_sharp, mode
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (user_id, date) DO UPDATE SET
            achilles = excluded.achilles, heel = excluded.heel, foot = excluded.foot,
            shin = excluded.shin, knee = excluded.knee, fingers = excluded.fingers,
            elbows = excluded.elbows, shoulders = excluded.shoulders, sleep_hours = excluded.sleep_hours,
            bone_focal = excluded.bone_focal, rest_night_pain = excluded.rest_night_pain,
            limp_or_pop = excluded.limp_or_pop, finger_pulley_sharp = excluded.finger_pulley_sharp,
            mode = excluded.mode`,
          user.id, input.date, input.achilles, input.heel, input.foot, input.shin, input.knee,
          input.fingers, input.elbows, input.shoulders, input.sleep_hours,
          input.bone_focal ? 1 : 0, input.rest_night_pain ? 1 : 0,
          input.limp_or_pop ? 1 : 0, input.finger_pulley_sharp ? 1 : 0, readiness.mode,
        );
        return { saved: true, readiness, ledgers: computeLedgers(activities, nowIso) };
      },
    }),
    saveActivity: action({
      input: z.strictObject({
        id: z.string().min(1).max(80),
        date: ymd,
        at: z.iso.datetime(),
        kind: z.enum(["run", "sprint", "strength", "climb", "hangboard"]),
        title: z.string().min(1).max(120),
        minutes: z.number().int().min(1).max(600),
        distance_m: z.number().int().min(0).max(100_000),
        footwear: z.enum(["cushioned", "zero_drop", "barefoot", "climbing", "other"]),
        down_climbed: z.boolean(),
        heavy_calves: z.boolean(),
        max_pain: score,
        pain_site: z.enum(["none", ...TISSUE_SITES] as ["none", ...TissueSite[]]),
        gait_changed: z.boolean(),
        rpe: z.number().int().min(1).max(10),
        notes: z.string().max(400),
      }),
      run({ db, user }, a) {
        db.query(
          `INSERT INTO activities (
            user_id, id, date, at, kind, title, minutes, distance_m, footwear,
            down_climbed, heavy_calves, max_pain, pain_site, gait_changed, rpe, notes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (user_id, id) DO UPDATE SET
            date = excluded.date, at = excluded.at, kind = excluded.kind, title = excluded.title,
            minutes = excluded.minutes, distance_m = excluded.distance_m, footwear = excluded.footwear,
            down_climbed = excluded.down_climbed, heavy_calves = excluded.heavy_calves,
            max_pain = excluded.max_pain, pain_site = excluded.pain_site,
            gait_changed = excluded.gait_changed, rpe = excluded.rpe, notes = excluded.notes`,
          user.id, a.id, a.date, a.at, a.kind, a.title, a.minutes, a.distance_m, a.footwear,
          a.down_climbed ? 1 : 0, a.heavy_calves ? 1 : 0, a.max_pain, a.pain_site,
          a.gait_changed ? 1 : 0, a.rpe, a.notes,
        );
        return { saved: true };
      },
    }),
    deleteActivity: action({
      input: z.strictObject({ id: z.string().min(1).max(80) }),
      run({ db, user }, { id }) {
        db.query("DELETE FROM activities WHERE user_id = ? AND id = ?", user.id, id);
        return { deleted: true };
      },
    }),
    saveTemplate: action({
      input: z.strictObject({
        id: z.string().min(1).max(60),
        name: z.string().min(1).max(100),
        minutes: z.number().int().min(5).max(180),
        summary: z.string().max(300),
        exercises: z.array(exerciseSchema).min(1).max(20),
      }),
      run({ db, user }, t) {
        db.query(
          `INSERT INTO templates (user_id, id, name, minutes, summary, exercises_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (user_id, id) DO UPDATE SET
             name = excluded.name, minutes = excluded.minutes, summary = excluded.summary,
             exercises_json = excluded.exercises_json, updated_at = excluded.updated_at`,
          user.id, t.id, t.name, t.minutes, t.summary, JSON.stringify(t.exercises), new Date().toISOString(),
        );
        return { saved: true };
      },
    }),
    deleteTemplate: action({
      input: z.strictObject({ id: z.string().min(1).max(60) }),
      run({ db, user }, { id }) {
        db.query("DELETE FROM templates WHERE user_id = ? AND id = ?", user.id, id);
        return { deleted: true };
      },
    }),
    setSharing: action({
      input: z.strictObject({
        display_name: z.string().trim().min(1).max(40),
        visibility: z.enum(["private", "commons"]),
        share_symptoms: z.boolean(),
      }),
      run({ db, user }, s) {
        db.query(
          `INSERT INTO sharing (user_id, display_name, visibility, share_symptoms, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (user_id) DO UPDATE SET
             display_name = excluded.display_name, visibility = excluded.visibility,
             share_symptoms = excluded.share_symptoms, updated_at = excluded.updated_at`,
          user.id, s.display_name, s.visibility, s.share_symptoms ? 1 : 0, new Date().toISOString(),
        );
        return { saved: true };
      },
    }),
    dashboard: action({
      input: z.strictObject({ now: z.iso.datetime().optional() }),
      run({ db, user }, { now }) {
        const nowIso = now ?? new Date().toISOString();
        const mornings = loadMornings(db, user.id);
        const activities = loadActivities(db, user.id);
        const templates = loadTemplates(db, user.id);
        const sharing = loadSharing(db, user.id);
        return {
          today: nowIso.slice(0, 10),
          readiness: evaluateReadiness(mornings, activities, nowIso),
          ledgers: computeLedgers(activities, nowIso),
          mornings: mornings.slice(0, 14),
          activities: activities.slice(0, 30),
          templates,
          starterTemplates: STARTER_TEMPLATES,
          sharing,
        };
      },
    }),
    // Read-only view of Commons members who explicitly opted into sharing their workouts & sessions.
    observeFeed: action({
      input: z.strictObject({ now: z.iso.datetime().optional() }),
      run({ db }, { now }) {
        const nowIso = now ?? new Date().toISOString();
        const sharedUsers = db
          .query<SharingRow>(
            "SELECT user_id, display_name, visibility, share_symptoms FROM sharing WHERE visibility = 'commons' ORDER BY updated_at DESC LIMIT 20",
          )
          .toArray();
        const athletes: ObservedAthlete[] = sharedUsers.map((s) => {
          const mornings = loadMornings(db, s.user_id);
          const activities = loadActivities(db, s.user_id, 40);
          const templates = loadTemplates(db, s.user_id);
          const readiness = evaluateReadiness(mornings, activities, nowIso);
          const shareSymptoms = Boolean(s.share_symptoms);
          return {
            owner_id: s.user_id,
            display_name: s.display_name,
            mode: readiness.mode,
            share_symptoms: shareSymptoms,
            ledgers: computeLedgers(activities, nowIso),
            recent_activities: activities.slice(0, 12).map((a) => ({
              id: a.id,
              date: a.date,
              at: a.at,
              kind: a.kind,
              title: a.title,
              minutes: a.minutes,
              distance_m: a.distance_m,
              footwear: a.footwear,
              down_climbed: a.down_climbed,
              heavy_calves: a.heavy_calves,
              rpe: a.rpe,
              ...(shareSymptoms ? { max_pain: a.max_pain, pain_site: a.pain_site, notes: a.notes } : {}),
            })),
            templates,
          };
        });
        return { athletes };
      },
    }),
    // Lets a signed-in Commons member clone a shared template into their own isolated account.
    copySharedTemplate: action({
      input: z.strictObject({ owner_id: z.string().min(1).max(80), template_id: z.string().min(1).max(60) }),
      run({ db, user }, { owner_id, template_id }) {
        const owner = db
          .query<SharingRow>("SELECT user_id, display_name, visibility, share_symptoms FROM sharing WHERE user_id = ? AND visibility = 'commons'", owner_id)
          .toArray()[0];
        if (!owner) throw new Error("Shared template not available");
        const row = db
          .query<TemplateRow>("SELECT id, name, minutes, summary, exercises_json FROM templates WHERE user_id = ? AND id = ?", owner_id, template_id)
          .toArray()[0];
        if (!row) throw new Error("Template not found");
        const clonedId = `${row.id}-copy`;
        db.query(
          `INSERT INTO templates (user_id, id, name, minutes, summary, exercises_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (user_id, id) DO UPDATE SET
             name = excluded.name, minutes = excluded.minutes, summary = excluded.summary,
             exercises_json = excluded.exercises_json, updated_at = excluded.updated_at`,
          user.id, clonedId, `${row.name} (from ${owner.display_name})`, row.minutes, row.summary, row.exercises_json, new Date().toISOString(),
        );
        return { copied: true, id: clonedId };
      },
    }),
  },
});
