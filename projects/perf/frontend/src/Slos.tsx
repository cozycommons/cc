import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { CircleCheck, CircleDashed, OctagonAlert } from "lucide-react";
import { useState } from "react";
import { count, ms, plain, plural, subject } from "./format";
import { CacheSplit, Latency, Section } from "./parts";
import type { Numbers, Snapshot, Target } from "./types";

const LEVELS = { apps: "Apps", surfaces: "Pages", last_day: "Games" };
type Level = keyof typeof LEVELS;
const isLevel = (value: string | null): value is Level => value !== null && value in LEVELS;

function Verdict({ numbers, target }: { numbers: Numbers; target: number }) {
  if (numbers.low_sample) return <span className="verdict" data-verdict="few"><CircleDashed aria-hidden="true" />Too few loads</span>;
  const met = (numbers.p99_ms ?? 0) <= target;
  return <span className="verdict" data-verdict={met ? "met" : "missed"}>{met ? <CircleCheck aria-hidden="true" /> : <OctagonAlert aria-hidden="true" />}{met ? "Within target" : "Over target"}</span>;
}

function Funnel({ numbers }: { numbers: Numbers }) {
  const steps: [string, number, boolean?][] = [
    ["Launches", numbers.launches], ["Completed", numbers.samples], ["Reloaded", numbers.reloads],
    ["Rage-reloaded", numbers.rage_reloads, true], ["Stuck or failed", numbers.stuck + numbers.errors, true],
  ];
  return (
    <ol className="funnel">
      {steps.map(([name, value, bad]) => (
        <li key={name}><span>{name}</span><span className="track"><i data-bad={bad ? "" : undefined} data-none={value ? undefined : ""} style={{ width: `${Math.min(100, (value / Math.max(1, numbers.launches)) * 100)}%` }} /></span><b>{count(value)}</b></li>
      ))}
    </ol>
  );
}

function TargetCard({ target, slo }: { target: Target; slo: number }) {
  const { app, surface, name, samples, low_sample: low } = target;
  const title = name ? subject({ game: name, route: null, surface: "" }) : surface ?? app;
  const figures: [string, number | null][] = [["p50", target.p50_ms], ["p95", target.p95_ms], ["p99", target.p99_ms]];
  return (
    <article className="panel slo" aria-label={title}>
      <header><h2>{title}</h2>{title !== app && <span className="muted">{name ? `${app}, ${surface}` : app}</span>}<Verdict numbers={target} target={slo} /></header>
      <dl className="percentiles">
        {figures.map(([key, value]) => (
          <div key={key}><dt>{key}</dt><dd>{key === "p99" && low ? <span className="muted">needs 30</span> : value === null ? <span className="muted">none</span> : <><small>≤</small> {ms(value)}</>}</dd></div>
        ))}
        <div><dt>samples</dt><dd>n={count(samples)}</dd></div>
      </dl>
      <Latency numbers={target} raw={target.raw_ms} />
      <h3>What became of each launch</h3>
      <Funnel numbers={target} />
      <h3>Device cache</h3>
      <CacheSplit cache={target.cache} />
    </article>
  );
}

const DROPPED: Record<string, string> = {
  budget_success: "Good loads, day almost full", budget_anonymous: "Signed out, day almost full", budget_notable: "Lesser events, day almost full", budget_fatal: "All events, day full",
  sampled: "Good loads, sampled 1 in 10", duplicate: "Sent twice", rate_limited: "One sender sent too many", stale: "More than 14 days old", invalid: "Not in the agreed form",
  lost_by_api: "Lost before the API could send them", issue_limit: "Over 100 new issues in a day",
};

export function Budget({ today }: { today: Snapshot["today"] }) {
  const share = today.row_writes / today.row_write_limit;
  const dropped = Object.entries(today.dropped).sort(([, a], [, b]) => b - a);
  return (
    <Section title="Writes today" aside={`${today.day} UTC`} wide>
      <div className="budget">
        <div>
          <p className="big"><b>{count(today.row_writes)}</b> / {count(today.row_write_limit)} <span className="muted">rowsWritten</span></p>
          <div className="meter" role="meter" aria-label="Rows written today" aria-valuemin={0} aria-valuemax={today.row_write_limit} aria-valuenow={today.row_writes} data-level={share >= 0.9 ? "critical" : share >= 0.7 ? "warning" : "good"}><i style={{ width: `${Math.min(100, share * 100)}%` }} /></div>
          <p className="muted">{count(today.accepted)} events kept.{today.sampling && " Good loads are now sampled, 1 in 10."}</p>
        </div>
        <div>
          <h3>Dropped</h3>
          {dropped.length === 0 ? <p className="muted">Nothing was dropped today.</p> : <ul className="tally">{dropped.map(([reason, times]) => <li key={reason}><span>{DROPPED[reason] ?? plain(reason)}</span><b>{count(times)}</b></li>)}</ul>}
        </div>
      </div>
    </Section>
  );
}

export function Slos({ snapshot }: { snapshot: Snapshot }) {
  const [level, setLevel] = useState<Level>("last_day");
  const targets = snapshot[level];
  const strangers = snapshot.anonymous_last_day;
  return (
    <div className="page">
      <header className="pane-head">
        <h1>SLOs</h1>
        <SegmentedControl aria-label="Group loads by" value={level} onValueChange={(value) => { if (isLevel(value)) setLevel(value); }}>
          {Object.entries(LEVELS).map(([value, label]) => <SegmentedControlItem key={value} value={value}>{label}</SegmentedControlItem>)}
        </SegmentedControl>
        <span className="muted sorted">Last 24 hours, 99% within {ms(snapshot.slo_ms)}</span>
      </header>
      {targets.length === 0 && <p className="empty">Nobody signed in has loaded a page in the last 24 hours.</p>}
      <div className="cards">{targets.map((target) => <TargetCard key={[target.app, target.surface, target.name].join("|")} target={target} slo={snapshot.slo_ms} />)}</div>
      <Budget today={snapshot.today} />
      {strangers.launches > 0 && <p className="muted">People signed out made {plural(strangers.launches, "more launch", "more launches")}. No number above counts them, because anyone can send them.</p>}
    </div>
  );
}
