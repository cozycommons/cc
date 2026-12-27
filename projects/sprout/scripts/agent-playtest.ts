// Plays Sprout as a new learner for 14 days: the real Worker and Durable Object, the app's own bite code, and a clock it moves.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import type { LaneType } from "../src/contracts/watch.ts";
import type { BiteFeedback, RecentBite } from "../src/contracts/table.ts";
import { bundleWorker, sproutWorker } from "../tests/runtime.ts";

const DAY_MS = 86_400_000;
const START = Date.parse("2026-12-28T09:00:00Z");
const WINDOW_DAYS = 7;
const table = fileURLToPath(new URL("../frontend/src/table/", import.meta.url));

type Bites = typeof import("../frontend/src/table/bites.ts") & typeof import("../frontend/src/table/openBites.ts") &
  typeof import("../frontend/src/journey/stops.ts");
interface State { recent_bites: RecentBite[]; ear_cards: { id: string; due_at: number }[]; stats: { total_reviews: number; total_cards: number } }
interface Progress { nodes: { node_id: string; mastery: 0 | 1 | 2 | 3 }[] }
interface Scenario { name: string; lane: LaneType; library: boolean; history: boolean; days: number; user: string }
interface Hit { method: string; path: string; status: number }

async function loadBites(): Promise<Bites> {
  const { outputFiles } = await build({
    stdin: { contents: 'export * from "./bites"; export * from "./openBites"; export { journeyOf } from "../journey/stops";', resolveDir: table, loader: "ts" },
    bundle: true, format: "esm", platform: "neutral", mainFields: ["module", "main"], write: false,
  });
  return (await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`)) as Bites;
}

async function play(app: Bites, runtime: Miniflare, { name, lane, library, history, days, user }: Scenario) {
  const hits: Hit[] = [];
  const lastShown = new Map<string, number>();
  const [deadEnds, exercises, shown, repeats] = [[], [], [], []] as string[][];
  const [newPerDay, gaps] = [[], []] as number[][];
  let [silent, phraseSteps, now, reviews] = [0, 0, START, 0];

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await runtime.dispatchFetch(`https://sprout.test${path}`, {
      method,
      headers: { "Content-Type": "application/json", "X-Commons-App-User": user, "X-Playtest-Now": String(now) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    hits.push({ method, path, status: response.status });
    const text = await response.text();
    if (response.ok) return JSON.parse(text) as T;
    deadEnds.push(`${method} ${path}: ${response.status} ${text.slice(0, 200)}`);
    return {} as T;
  }

  const seedLibrary = app.feedPool(library ? app.openPool.flat() : []);
  await call("GET", "/api/sprout/state");
  await call("PATCH", "/api/sprout/prefs", { primary_lane: lane });
  await call("PATCH", "/api/sprout/user-prefs", { onboarding_completed: true, audience_preset: "adult", avatar_id: "red-panda" });
  await call("POST", "/api/sprout/level-set", { lane, ear_band: 1, tone_score: 40, read_band: 1, speak_band: 1 });

  for (let on = 0; on < days; on += 1) {
    now = START + on * DAY_MS;
    const day = new Date(now).toISOString().slice(0, 10);
    const state = await call<State>("GET", "/api/sprout/state");
    const { nodes = [] } = await call<Progress>("GET", "/api/sprout/graph/progress");
    const mastery = new Map(nodes.map((node) => [node.node_id, node.mastery]));
    const active = app.journeyOf(lane, {}, (id) => mastery.get(id) ?? 0).find((entry) => entry.state === "active");
    const prefer = (active?.stop[lane].nodes ?? []).flatMap((id) => (id.startsWith("pattern:") && !mastery.get(id) ? [id.slice(8)] : []));
    const seen = new Map((history ? (state.recent_bites ?? []) : []).map((bite) => [bite.id, bite.day]));
    const diner = { feed: seedLibrary, open: app.openPool, lane, kids: false, day, seed: `${user} ${day}`, prefer, seen };
    const today = app.proposeDishes(diner);
    if (new Set(today.map(({ biteId }) => biteId)).size !== 3) deadEnds.push(`day ${on + 1}: the same bite was offered twice`);
    const lock = (bites: typeof today) => call<{ bites: typeof today }>("POST", "/api/sprout/bites/day", { lane, day, bites });
    await lock(today);
    let fresh = 0;

    for (const dish of today) {
      const { bite, substituted } = app.dishFor(dish, diner);
      if (substituted || bite.kind === "clip") throw new Error(`day ${on + 1}: ${dish.biteId} cannot be opened`);
      now += 60_000;
      await call("POST", "/api/sprout/bites/seen", { bite_id: bite.id, lane, day });
      const steps = app.stepsFor(bite, [], app.openPool);
      if (steps.length === 0) deadEnds.push(`day ${on + 1}: ${bite.id} has no steps`);
      for (const step of steps) {
        if (step.type === "watch") continue;
        exercises.push(step.type === "choose" ? step.ask : step.type);
        phraseSteps += 1;
        if (!step.phrase.audio) silent += 1;
        if (step.type === "choose" && (step.options.length < 2 || step.options.filter((option) => option.correct).length !== 1)) {
          deadEnds.push(`day ${on + 1}: ${bite.id} ${step.ask} cannot be answered`);
        }
      }
      for (const { text } of bite.phrases) {
        const before = lastShown.get(text);
        shown.push(text);
        if (before === undefined) fresh += 1;
        else gaps.push(on - before);
        if (before !== undefined && on - before < WINDOW_DAYS) repeats.push(text);
        lastShown.set(text, on);
      }
      for (const tag of bite.patternTags) await call("POST", "/api/sprout/graph/node-event", { node_id: `pattern:${tag}`, event: "recognized" });
      const [phrase] = bite.phrases;
      await call("POST", "/api/sprout/words", {
        lane, word: phrase.syllables.map(({ char }) => char).join(""), reading: app.readingOf(phrase), clip_id: "", line_id: "", word_id: "",
        line_text: phrase.text, line_english: phrase.english, clip_audio_ref: null, english: phrase.english,
      });
      const feedback: BiteFeedback = (["again", "boring", "too_hard"] as const)[(on + dish.slot) % 3];
      await call("POST", "/api/sprout/bites/seen", { bite_id: bite.id, lane, day, feedback });
    }
    newPerDay.push(fresh);
    const second = await lock(app.proposeDishes({ ...diner, prefer: [], seed: "another device" }));
    if (JSON.stringify(second.bites) !== JSON.stringify(today)) deadEnds.push(`day ${on + 1}: a second device got other bites`);

    const queue = await call<State>("GET", "/api/sprout/state");
    for (const card of (queue.ear_cards ?? []).filter(({ due_at }) => due_at <= now)) {
      reviews += 1;
      await call("POST", "/api/sprout/words/review", { card_id: card.id, rating: reviews % 5 === 0 ? 1 : 3 });
    }
    for (const path of ["words", "cards", "brief", "phrase-packs", "tables"]) await call("GET", `/api/sprout/${path}`);
  }

  const end = await call<State>("GET", "/api/sprout/state");
  if (end.stats?.total_reviews !== reviews) deadEnds.push(`${reviews} reviews were sent and ${end.stats?.total_reviews} were kept`);
  if (new Set((end.recent_bites ?? []).map(({ day }) => day)).size === 0) deadEnds.push("no bite history was kept");

  let [streak, longest] = [0, 0];
  exercises.forEach((exercise, i) => {
    streak = exercise === exercises[i - 1] ? streak + 1 : 1;
    longest = Math.max(longest, streak);
  });
  const percent = (part: number, whole: number) => (whole === 0 ? 0 : Math.round((part / whole) * 1000) / 10);
  return {
    name, days, phrases_shown: shown.length, distinct_phrases: lastShown.size,
    repeat_rate_7d_percent: percent(repeats.length, shown.length),
    shortest_repeat_gap_days: gaps.length === 0 ? null : Math.min(...gaps),
    longest_same_exercise_streak: longest,
    new_phrases_per_day: newPerDay,
    reviews, requests: hits.length,
    status_5xx: hits.filter(({ status }) => status >= 500).length,
    unexpected_4xx: hits.filter(({ status }) => status >= 400 && status < 500).length,
    dead_ends: deadEnds, steps_without_audio: `${silent} of ${phraseSteps}`,
  };
}

export async function playtest(days = 14) {
  const [app, worker] = await Promise.all([loadBites(), bundleWorker("scripts/playtest-worker.ts")]);
  const scenarios = (["cantonese", "mandarin"] as const).flatMap((lane) =>
    [false, true].flatMap((library) =>
      [true, false].map((history): Scenario => ({
        name: `${lane}, ${library ? "shuffled library" : "starter bites"}, ${history ? "with" : "without"} history`, lane, library, history, days,
        user: `10000000-0000-4000-8000-0000000000${lane === "cantonese" ? "c" : "d"}${Number(library) * 2 + Number(history)}`,
      }))));
  const runtime = new Miniflare({ cf: false, workers: [sproutWorker(worker, {})] });
  const reports = await runtime.ready
    .then(() => Promise.all(scenarios.map((scenario) => play(app, runtime, scenario))))
    .finally(() => runtime.dispose());
  const live = reports.filter((_, i) => scenarios[i].history);
  const ok = live.every((report) => report.dead_ends.length === 0 && report.repeat_rate_7d_percent === 0 && report.longest_same_exercise_streak === 1);
  return { verdict: ok ? "PASS" : "FAIL", live, baseline_without_history: reports.filter((_, i) => !scenarios[i].history) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const days = Number(process.argv[2] ?? 14);
  if (!Number.isInteger(days) || days < 1 || days > 60) throw new Error("Usage: npm run playtest -- [days 1-60]");
  const report = await playtest(days);
  console.log(JSON.stringify(report, null, 1).replace(/\[[\s\d,]+\]/g, (list) => list.replace(/\s+/g, "")));
  process.exitCode = report.verdict === "PASS" ? 0 : 1;
}
