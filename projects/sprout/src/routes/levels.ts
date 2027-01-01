import {
  CheckInput, LevelEventInput, lineIds, SettleInput, type EventKind, type LaneLevels, type LevelsByLane, type Line, type LineSource, type LineState,
} from "../contracts/levels.ts";
import { fromBands, levelName, lineState, mergeBands, planOf, toBands, type Levels } from "../levels/start.ts";
import { decide, isDue, mixedUntil, type LevelEvent } from "../levels/week.ts";
import { addDays } from "../levels/days.ts";
import { columnsOf, json, type SproutStorage, type SqlRow, type SqlValue } from "../storage";
import { parseBody, type RouteHandler } from "./context";

interface BandsRow {
  lane: string;
  ear_band: number;
  tone_score: number;
  read_band: number;
  speak_band: number;
  summary: string;
}

interface LineRow extends SqlRow {
  lane: string;
  line: Line;
  level: number;
  source: LineSource;
  note: LineState["note"];
  changed_day: string;
  next_level: number | null;
  next_day: string | null;
  reach_day: string | null;
  floor_day: string | null;
  revisit: string;
  mixed_until: string | null;
}

interface CheckRow extends SqlRow {
  lane: string;
  player: string;
  background: string;
  speaks_other: number;
  day: string;
}

/** Enough for four reach items, three floor items, three "said back" answers and a week of moves, with room for a mixed week. */
const EVENTS_READ = 60;

const each = <T>(make: (line: Line) => T) => Object.fromEntries(lineIds.map((line) => [line, make(line)])) as Record<Line, T>;

function stateOf({ level, source, note, changed_day, next_level, next_day, reach_day, floor_day, revisit, mixed_until }: LineRow): LineState {
  return { level, source, note, changed_day, next_level, next_day, reach_day, floor_day, revisit: JSON.parse(revisit) as string[], mixed_until };
}

/** Every language the learner has a level in. Old bands are read as lines until something is saved over them. */
export function readLevels(storage: SproutStorage, userId: string, bands: readonly BandsRow[]): LevelsByLane {
  const rows = storage.query<LineRow>(`SELECT ${columnsOf("level_lines")} FROM level_lines WHERE user_id = ?`, userId);
  const checks = storage.query<CheckRow>(`SELECT ${columnsOf("level_checks")} FROM level_checks WHERE user_id = ?`, userId);
  const lanes = new Set([...bands.map(({ lane }) => lane), ...rows.map(({ lane }) => lane)]);
  return Object.fromEntries(
    [...lanes].map((lane) => {
      const old = bands.find((row) => row.lane === lane);
      const carried = old && fromBands(old);
      const [check] = checks
        .filter((row) => row.lane === lane)
        .map(({ player, background, speaks_other, day }) => ({ player, background, speaks_other: Boolean(speaks_other), day }));
      const lines = each((line) => {
        const saved = rows.find((row) => row.lane === lane && row.line === line);
        return saved ? stateOf(saved) : lineState(carried?.[line] ?? { level: 0, source: "unknown", note: "" });
      });
      return [lane, { lines, check: (check ?? null) as LaneLevels["check"] }];
    }),
  );
}

const bandsOf = (storage: SproutStorage, userId: string) =>
  storage.query<BandsRow & SqlRow>(`SELECT ${columnsOf("level_profiles")} FROM level_profiles WHERE user_id = ?`, userId);

const laneLevels = (storage: SproutStorage, userId: string, lane: string): LaneLevels =>
  readLevels(storage, userId, bandsOf(storage, userId))[lane] ?? { lines: each(() => lineState({ level: 0, source: "unknown", note: "" })), check: null };

function saveLine(storage: SproutStorage, userId: string, lane: string, line: Line, state: LineState): void {
  const { level, source, note, changed_day, next_level, next_day, reach_day, floor_day, revisit, mixed_until } = state;
  const values: SqlValue[] = [level, source, note, changed_day, next_level, next_day, reach_day, floor_day, JSON.stringify(revisit), mixed_until];
  storage.query(
    `INSERT OR REPLACE INTO level_lines (user_id, lane, line, level, source, note, changed_day, next_level, next_day, reach_day, floor_day, revisit, mixed_until)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    userId, lane, line, ...values,
  );
}

/** Always all four, so a carried-over line is never read again from bands that were saved after it. */
function saveLines(storage: SproutStorage, userId: string, lane: string, lines: LaneLevels["lines"]): void {
  for (const line of lineIds) saveLine(storage, userId, lane, line, lines[line]);
}

function addEvent(storage: SproutStorage, userId: string, lane: string, event: LevelEvent): void {
  const { line, kind, level, item, hit, day } = event;
  const [{ seq }] = storage.query<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM level_events WHERE user_id = ?", userId);
  storage.query(
    "INSERT INTO level_events (user_id, seq, lane, line, kind, level, item, hit, day) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    userId, seq, lane, line, kind, level, item, hit ? 1 : 0, day,
  );
}

function eventsOf(storage: SproutStorage, userId: string, lane: string, line: Line): LevelEvent[] {
  return storage
    .query<{ kind: EventKind; level: number; item: string; hit: number; day: string }>(
      "SELECT kind, level, item, hit, day FROM level_events WHERE user_id = ? AND lane = ? AND line = ? ORDER BY seq DESC LIMIT ?",
      userId, lane, line, EVENTS_READ,
    )
    .map((row) => ({ ...row, line, hit: Boolean(row.hit) }))
    .reverse();
}

/** Older app versions and coaches still read the four bands. */
function saveBandsFrom(storage: SproutStorage, userId: string, lane: string, levels: Levels, summary: string, now: number): void {
  const { ear_band, tone_score, read_band, speak_band } = toBands(levels);
  storage.query(
    `INSERT OR REPLACE INTO level_profiles (user_id, lane, ear_band, tone_score, read_band, speak_band, summary, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    userId, lane, ear_band, tone_score, read_band, speak_band, summary, new Date(now).toISOString(),
  );
}

function moveLine(storage: SproutStorage, userId: string, lane: string, line: Line, state: LineState, level: number, source: LineSource, day: string): LineState {
  addEvent(storage, userId, lane, { line, kind: "moved", level, item: "", hit: true, day });
  return { ...state, level, source, note: source === "told" ? "asked" : "practice", changed_day: day, next_level: null, next_day: null, revisit: [] };
}

/** Moves waiting for `day` start. Returns the lines that moved, in every language. */
function settle(storage: SproutStorage, userId: string, day: string, now: number): { lane: string; line: Line; from: number; to: number }[] {
  const moved: { lane: string; line: Line; from: number; to: number }[] = [];
  for (const [lane, { lines }] of Object.entries(readLevels(storage, userId, bandsOf(storage, userId)))) {
    const due = lineIds.filter((line) => isDue(lines[line], day));
    if (due.length === 0) continue;
    for (const line of due) {
      const { level: from, next_level: to, next_day } = lines[line];
      lines[line] = moveLine(storage, userId, lane, line, lines[line], to!, "measured", next_day!);
      moved.push({ lane, line, from, to: to! });
    }
    saveLines(storage, userId, lane, lines);
    saveBandsFrom(storage, userId, lane, lines, "First-week practice", now);
  }
  return moved;
}

/** A coach or an older app saved the four bands. */
export function applyBands(storage: SproutStorage, userId: string, input: BandsRow, day: string): void {
  const levels = readLevels(storage, userId, bandsOf(storage, userId))[input.lane];
  if (!levels) return;
  const changed = mergeBands(levels.lines, input);
  saveLines(storage, userId, input.lane, each((line) => (changed[line] ? lineState(changed[line], day) : levels.lines[line])));
}

const sourceNames: Record<LineSource, string> = { measured: "measured", told: "they told us", unknown: "not checked" };
const lineNames: Record<Line, string> = { ear: "Ear", mouth: "Mouth", tune: "Tune", eyes: "Eyes" };

/** One line for a tutor. It never calls something measured that the learner only told us. */
export function describeLevels(levels: LaneLevels): string {
  const lines = lineIds.map((line) => {
    const { level, source } = levels.lines[line];
    return `${lineNames[line]} ${source === "unknown" ? "" : `${level} of 6 `}(${sourceNames[source]})`;
  });
  const { mouth } = levels.lines;
  const shown = mouth.source === "unknown" ? "speaking not checked" : `"${levelName(mouth.level)}"`;
  return `${shown} · ${lines.join(" · ")} · pitch new things to say at level ${planOf(levels.lines, levels.check).missions}`;
}

export const levelRoutes: RouteHandler = async ({ request, path, method, userId, storage, now }) => {
  if (method !== "POST") return null;

  if (path === "/api/sprout/levels/check") {
    const { lane, day, player, background, speaks_other, lines } = await parseBody(request, CheckInput);
    storage.transaction(() => {
      storage.query("DELETE FROM level_events WHERE user_id = ? AND lane = ?", userId, lane);
      // A part that was skipped or cut this time says nothing new, so what an earlier check showed stays.
      const before = laneLevels(storage, userId, lane).lines;
      const kept = each((line) => (lines[line].source === "unknown" && before[line].source !== "unknown" ? before[line] : lineState(lines[line], day)));
      saveLines(storage, userId, lane, kept);
      storage.query(
        "INSERT OR REPLACE INTO level_checks (user_id, lane, player, background, speaks_other, day) VALUES (?, ?, ?, ?, ?, ?)",
        userId, lane, player, background, speaks_other ? 1 : 0, day,
      );
      saveBandsFrom(storage, userId, lane, kept, "Level check", now());
    });
    return json(laneLevels(storage, userId, lane));
  }

  if (path === "/api/sprout/levels/settle") {
    const { day } = await parseBody(request, SettleInput);
    const moved = storage.transaction(() => settle(storage, userId, day, now()));
    return json({ moved, levels: readLevels(storage, userId, bandsOf(storage, userId)) });
  }

  if (path !== "/api/sprout/levels/event") return null;
  const { lane, line, kind, from, item, hit, day } = await parseBody(request, LevelEventInput);
  storage.transaction(() => {
    settle(storage, userId, day, now());
    const { lines } = laneLevels(storage, userId, lane);
    let state = lines[line];
    addEvent(storage, userId, lane, { line, kind, level: from, item, hit, day });
    if (kind === "reach") state = { ...state, reach_day: day };
    if (kind === "floor") state = { ...state, floor_day: day, revisit: hit ? state.revisit.filter((id) => id !== item) : state.revisit };

    const decision = decide(eventsOf(storage, userId, lane, line), state.level, day);
    const wait = { next_level: null, next_day: null };
    if (decision.move === "none") state = { ...state, ...wait, revisit: decision.revisit.length > 0 ? decision.revisit : state.revisit };
    if (decision.move === "tomorrow") state = { ...state, next_level: decision.level, next_day: addDays(day, 1) };
    if (decision.move === "mix") {
      addEvent(storage, userId, lane, { line, kind: "mixed", level: state.level, item: "", hit: true, day });
      state = { ...state, ...wait, mixed_until: mixedUntil(day) };
    }
    if (decision.move === "now") {
      state = moveLine(storage, userId, lane, line, state, decision.level, decision.source, day);
      saveBandsFrom(storage, userId, lane, { ...lines, [line]: state }, "First-week practice", now());
    }
    saveLines(storage, userId, lane, { ...lines, [line]: state });
  });
  return json(laneLevels(storage, userId, lane));
};
