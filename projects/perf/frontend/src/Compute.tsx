import { Button } from "@ui-sdk/react/button";
import { Pause, Play } from "lucide-react";
import { useEffect } from "react";
import { THAW_PHASES } from "../../src/stages";
import { read } from "./api";
import { ago, clock, count, ms, plain, plural, short, subject, when } from "./format";
import { CacheSplit, Section, Sha, SplitBar } from "./parts";
import type { Go } from "./route";
import type { Tail, TailState } from "./tail";
import type { RequestCounts, Shown, Snapshot } from "./types";

export const TAIL_SAYS: Record<TailState, string> = {
  connecting: "Connecting", live: "Live", paused: "Paused", hidden: "Paused while hidden", waiting: "Reconnecting",
};
const REQUESTS: [keyof RequestCounts, string][] = [["slow_request", "Slow requests"], ["server_error", "Server errors"], ["shed_request", "Shed requests"]];
const HOUR = 3_600_000;

const lost = (event: Shown) => event.status === "error" || Number(event.status) >= 500 || ["stuck", "unsure", "reloaded"].includes(event.outcome ?? "");

function Hours({ snapshot }: { snapshot: Snapshot }) {
  const last = Math.floor(Date.parse(snapshot.built_at) / HOUR);
  const byHour = new Map(snapshot.hours.map((hour) => [Date.parse(hour.at) / HOUR, hour]));
  const hours = Array.from({ length: 48 }, (_, index) => ({ hour: last - 47 + index, numbers: byHour.get(last - 47 + index) }));
  const most = Math.max(1, ...snapshot.hours.map(({ launches }) => launches));
  const builds = snapshot.builds.map(({ sha, first_seen_at: at }) => ({ sha, at, hour: Date.parse(at) / HOUR })).filter(({ hour }) => hour >= last - 47);
  return (
    <Section title="Launches and builds" aside="Last 48 hours" wide>
      <div className="hours" role="img" aria-label={`${plural(snapshot.hours.reduce((all, { launches }) => all + launches, 0), "launch", "launches")} in 48 hours, at most ${most} in an hour`}>
        {hours.map(({ hour, numbers }) => {
          const failed = numbers ? Math.min(numbers.launches, numbers.stuck + numbers.errors) : 0;
          const tip = `${when(new Date(hour * HOUR).toISOString())}: ${plural(numbers?.launches ?? 0, "launch", "launches")}, ${failed} stuck or failed`;
          return (
            <span key={hour} className="hour" data-tip={tip}>
              {numbers && <><i data-part="lost" style={{ height: `${(failed / most) * 100}%` }} /><i data-part="fine" style={{ height: `${((numbers.launches - failed) / most) * 100}%` }} /></>}
            </span>
          );
        })}
        {builds.map(({ sha, at, hour }) => <b key={sha} className="build-mark" data-tip={`${short(sha)} first seen ${when(at)}`} style={{ left: `${((hour - (last - 47)) / 48) * 100}%` }} />)}
      </div>
      <ul className="legend"><li><i data-part="fine" />Launches</li><li><i data-part="lost" />Stuck or failed</li><li><i data-part="build" />A build seen for the first time</li></ul>
      <ul className="builds">{snapshot.builds.map(({ sha, first_seen_at: at }) => <li key={sha}><Sha sha={sha} /> <span className="muted">{ago(at)}</span></li>)}</ul>
    </Section>
  );
}

function Thaws({ fridge }: { fridge: Snapshot["fridge"] }) {
  if (!fridge.thaws) return <p className="muted">No download from Fridge took 3 seconds or more to start and finish.</p>;
  return (
    <>
      <p className="big"><b>{count(fridge.thaws)}</b> <span className="muted">thaws of 3 s or more. Half within {ms(fridge.total.p50_ms)}, 95% within {ms(fridge.total.p95_ms)}.</span></p>
      {(["p50_ms", "p95_ms"] as const).map((key) => (
        <div key={key} className="thaw"><h3>{key === "p50_ms" ? "Typical (p50)" : "Slowest (p95)"}</h3>
          <SplitBar label="Fridge thaw phases" unit={ms} parts={THAW_PHASES.map((phase) => ({ key: phase, label: { queue: "Queue", first_byte: "First byte", transfer: "Transfer" }[phase], value: fridge.phases[phase][key] ?? 0 }))} />
        </div>
      ))}
      <p className="muted">Each phase is measured on its own, so the parts do not add up to the total.</p>
    </>
  );
}

export function Compute({ snapshot, tail, go }: { snapshot: Snapshot; tail: Tail; go: Go }) {
  const { add } = tail;
  useEffect(() => { read<{ events: Shown[] }>("events").then(({ events }) => add(events, 0), () => {}); }, [add]);
  // The tail is ahead of the summary, so what came since is added to its counts.
  const since = (stage: string) => tail.seen.filter(({ receivedAt, event }) => receivedAt && event.stage === stage && event.at > snapshot.built_at).length;
  const cache = snapshot.apps.reduce((all, { cache: each }) => ({
    hit: all.hit + each.hit, partial: all.partial + each.partial, miss: all.miss + each.miss, evicted: all.evicted + each.evicted,
  }), { hit: 0, partial: 0, miss: 0, evicted: 0 });
  return (
    <div className="page compute">
      <header className="pane-head"><h1>Fridge &amp; Compute</h1><span className="muted sorted">Last 24 hours{snapshot.partial && ", newest 5,000 events"}</span></header>
      <div className="counts">
        {REQUESTS.map(([key, label]) => {
          const value = snapshot.api[key] + since(key);
          return <div key={key} className="panel"><span>{label}</span><b data-bad={value && key !== "slow_request" ? "" : undefined}>{count(value)}</b><span className="mono muted">{key}</span></div>;
        })}
      </div>
      <Section title="Live tail" aside={<span className="live" data-state={tail.state}>{TAIL_SAYS[tail.state]}</span>} wide>
        <div className="tail-bar"><Button onClick={tail.toggle}>{tail.paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}{tail.paused ? "Resume" : "Pause"}</Button><span className="muted">{plural(tail.seen.length, "event")}. It stops by itself while this page is hidden.</span></div>
        {tail.seen.length === 0 ? <p className="empty">No events yet. New ones appear here as they come in.</p> : (
          <ol className="tail" tabIndex={0} aria-label="Newest events">
            {tail.seen.map(({ key, event }) => (
              <li key={key} data-lost={lost(event) ? "" : undefined}>
                <time dateTime={event.at}>{clock(event.at)}</time>
                <span className="mono">{plain(event.outcome ?? event.stage)}</span>
                <span className="who">{event.method} {subject(event)}{event.error_class && <em>{plain(event.error_class)}</em>}</span>
                <span className="mono">{event.duration_ms === null ? "" : ms(event.duration_ms)}</span>
                {event.photo_code ? <button type="button" className="mono" onClick={() => go({ view: "codes", id: event.photo_code })}>{event.photo_code}</button> : <span className="mono muted">{event.build ? short(event.build) : ""}</span>}
              </li>
            ))}
          </ol>
        )}
      </Section>
      <Hours snapshot={snapshot} />
      <Section title="Fridge thaws"><Thaws fridge={snapshot.fridge} /></Section>
      <Section title="Files already on the device" aside="Warm loads need no Fridge"><CacheSplit cache={cache} /></Section>
      <Section title="Routes with trouble" wide>
        {snapshot.api.routes.length === 0 ? <p className="muted">The API reported no slow or failed request.</p> : (
          <div className="scroll" tabIndex={0} role="group" aria-label="Routes, scrolls sideways"><table>
            <thead><tr><th>Route</th><th>Slow</th><th>Errors</th><th>Shed</th><th>Worst</th><th>Last</th></tr></thead>
            <tbody>{snapshot.api.routes.map((route) => (
              <tr key={route.route}><th scope="row" className="mono">{route.route}</th><td>{count(route.slow_request)}</td><td>{count(route.server_error)}</td><td>{count(route.shed_request)}</td><td>{ms(route.worst_ms)}</td><td>{ago(route.last_at)}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </Section>
    </div>
  );
}
