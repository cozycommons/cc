import { THAW_PHASES, TIMED_STAGES } from "../../src/stages";
import { plain, short } from "./format";
import type { Shown } from "./types";

export type SpanKind = "stage" | "api" | "fridge";
export interface Span { value: string; label: string; start: number; duration: number; kind: SpanKind; failed: boolean; note: string; children?: Span[] }
export interface Mark { at: number; label: string; bad: boolean }
export interface Launch {
  trace: string;
  startedAt: number;
  length: number;
  spans: Span[];
  marks: Mark[];
  /** The best report of the launch, or null when only the API saw it. */
  report: Shown | null;
  events: Shown[];
  /** Requests with the same trace that came long before or after, which would flatten the rest of the timeline. */
  apart: Shown[];
  /** Whether the page said how long each stage took. */
  timed: boolean;
}

const NEAR_MS = 60_000;
const LOST = new Set(["stuck", "unsure", "session_error", "session_timeout", "shelf_error", "killed"]);
const outcomeOf = (event: Shown) => event.outcome ?? String(event.status);
const isBad = (event: Shown) => LOST.has(outcomeOf(event)) || event.status === "error";
const total = (values: (number | undefined)[]) => values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
const lengthOf = (event: Shown) => Math.max(event.duration_ms ?? 0, total(Object.values(event.stages_ms ?? {})));

function stageSpans(event: Shown, start: number): Span[] {
  const spans: Span[] = [];
  let at = start;
  const failing = isBad(event);
  for (const stage of TIMED_STAGES) {
    const duration = event.stages_ms?.[stage];
    if (duration === undefined) continue;
    spans.push({ value: `stage:${stage}`, label: stage, start: at, duration, kind: "stage", failed: failing && stage === event.stage, note: "" });
    at += duration;
  }
  const rest = start + (event.duration_ms ?? 0) - at;
  if (spans.length && event.duration_ms !== null) {
    spans.push({ value: "stage:ready", label: "ready", start: at, duration: Math.max(0, rest), kind: "stage", failed: false, note: "" });
  }
  if (!spans.length) {
    const label = event.duration_ms === null ? event.stage : "whole load";
    spans.push({ value: "stage:all", label, start, duration: event.duration_ms ?? 0, kind: "stage", failed: failing, note: "" });
  }
  return spans;
}

function serverSpan(event: Shown, index: number, zero: number): Span {
  const duration = event.duration_ms ?? 0;
  const start = Date.parse(event.at) - duration - zero;
  let at = start;
  const phases = THAW_PHASES.flatMap((phase): Span[] => {
    const took = event.phases_ms?.[phase];
    if (took === undefined) return [];
    const span: Span = { value: `api:${index}:${phase}`, label: plain(phase), start: at, duration: took, kind: "fridge", failed: false, note: "" };
    at += took;
    return [span];
  });
  const fridge = phases.length > 0 || /(^|\/)fridge[/ ]/.test(event.route ?? "");
  return {
    value: `api:${index}`, label: [event.method === "GET" ? "" : event.method, event.route].filter(Boolean).join(" "), start, duration, kind: fridge ? "fridge" : "api",
    failed: Number(event.status) >= 500, note: Number(event.status) >= 400 ? String(event.status) : "", ...(phases.length > 0 && { children: phases }),
  };
}

function launchOf(trace: string, events: Shown[]): Launch {
  const inOrder = [...events].sort((a, b) => a.at.localeCompare(b.at));
  const loads = inOrder.filter(({ surface }) => surface !== "api");
  const report = loads.findLast(({ stages_ms: stages }) => stages) ?? loads.findLast(({ duration_ms: ms }) => ms !== null) ?? loads.at(-1) ?? null;
  const [from, to] = report ? [Date.parse(report.at) - lengthOf(report), Date.parse(report.at)] : [-Infinity, Infinity];
  const [server, apart]: Shown[][] = [[], []];
  for (const event of inOrder.filter(({ surface }) => surface === "api")) {
    const end = Date.parse(event.at);
    (end < from - NEAR_MS || end - (event.duration_ms ?? 0) > to + NEAR_MS ? apart : server).push(event);
  }
  const starts = [
    ...(report ? [from] : []),
    ...server.map((event) => Date.parse(event.at) - (event.duration_ms ?? 0)),
  ];
  const startedAt = Math.min(...starts);
  const spans = [
    ...(report ? stageSpans(report, from - startedAt) : []),
    ...server.map((event, index) => serverSpan(event, index, startedAt)),
  ];
  const marks = loads.map((event): Mark => ({ at: Date.parse(event.at) - startedAt, label: plain(outcomeOf(event)), bad: isBad(event) }))
    .filter(({ at }) => at >= 0);
  const length = Math.max(1, ...spans.map(({ start, duration }) => start + duration), ...marks.map(({ at }) => at));
  return { trace, startedAt, length, spans, marks, report, events: inOrder, apart, timed: Boolean(report?.stages_ms) };
}

/** One launch for each trace, newest first. A code holds only the start of a trace, so it can fit more than one. */
export function launchesOf(events: Shown[]): Launch[] {
  const known = events.filter((event) => event.trace !== null);
  return [...Map.groupBy(known, ({ trace }) => trace ?? "")].map(([trace, group]) => launchOf(trace, group)).sort((a, b) => b.startedAt - a.startedAt);
}

const STAGE_MEANS: Record<string, string> = {
  connect: "while it was reaching the server", auth: "while it was signing in", manifest: "while it was reading the list",
  download: "while it was downloading", warm: "while the game was starting", ready: "after it was ready",
  chunk: "while a part of the page was loading", play: "during play",
};
export const meaning = (stage: string, errorClass: string) => `${plain(errorClass === "unknown" ? "unknown error" : errorClass)} ${STAGE_MEANS[stage] ?? ""}`.trim();
export const buildLabel = (sha: string | null | undefined) => (sha ? `build ${short(sha)}` : "build unknown");
