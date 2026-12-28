import { Button } from "@ui-sdk/react/button";
import {
  Waterfall, WaterfallAxis, WaterfallBar, WaterfallCell, WaterfallColumnHeader, WaterfallHeaderRow, WaterfallIndicator, WaterfallMark, WaterfallRow, WaterfallRowHeader,
} from "@ui-sdk/react/waterfall";
import { Check, ChevronRight, CircleAlert, Copy as CopyIcon, Flame, OctagonAlert, RotateCcw, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { SLO_MS } from "../../src/stages";
import { clock, count, ms, plain, plural, position, short, subject, TICKS } from "./format";
import type { Issue, Numbers, Shown } from "./types";
import { buildLabel, launchesOf, type Launch, type Span } from "./waterfall";

const SEVERITY = { critical: OctagonAlert, high: Flame, medium: TriangleAlert, low: CircleAlert };

export function SeverityBadge({ severity }: { severity: Issue["severity"] }) {
  const Icon = SEVERITY[severity];
  return <span className="severity" data-severity={severity}><Icon aria-hidden="true" />{severity}</span>;
}

export const StatusChip = ({ status }: { status: Issue["status"] }) => <span className="chip" data-status={status}>{plain(status)}</span>;

export const Regressed = ({ times }: { times: number }) => (times > 0
  ? <span className="chip regressed" title={`Came back ${plural(times, "time")} after it was resolved`}><RotateCcw aria-hidden="true" />REGRESSED{times > 1 && ` ${times}×`}</span>
  : null);

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function Copy({ text, label = "Copy" }: { text: string; label?: string }) {
  const [state, setState] = useState<"" | "Copied" | "Could not copy">("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    setState(await copyText(text) ? "Copied" : "Could not copy");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState(""), 2000);
  };
  return (
    <Button className="quiet" onClick={() => void copy()} aria-label={`${label}: ${text}`}>
      {state === "Copied" ? <Check aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}<span aria-live="polite">{state || label}</span>
    </Button>
  );
}

export const Command = ({ text }: { text: string }) => <div className="command"><code>{text}</code><Copy text={text} /></div>;

/** Events in each of the last 24 hours. */
export function Spark({ counts, tall = false }: { counts: number[]; tall?: boolean }) {
  const most = Math.max(1, ...counts);
  const sum = counts.reduce((all, each) => all + each, 0);
  return (
    <svg className={tall ? "spark tall" : "spark"} viewBox={`0 0 ${counts.length * 4} 20`} preserveAspectRatio="none" role="img"
      aria-label={`${plural(sum, "event")} in the last 24 hours, at most ${most} in an hour`}>
      {counts.map((each, hour) => {
        const height = each ? Math.max(3, (each / most) * 20) : 1;
        return (
          <rect key={hour} x={hour * 4} y={20 - height} width="3" height={height} data-empty={each ? undefined : ""}>
            <title>{`${plural(each, "event")}, ${hour === counts.length - 1 ? "this hour" : `${counts.length - 1 - hour} h ago`}`}</title>
          </rect>
        );
      })}
    </svg>
  );
}

const at = (value: number) => ({ left: `${position(value)}%` });

/** Load times on the one scale the app uses, with the 10 s target in the same place each time. */
export function Latency({ numbers, raw }: { numbers: Numbers; raw?: number[] }) {
  const { samples, low_sample: low, p50_ms: p50, p95_ms: p95, p99_ms: p99 } = numbers;
  const shown = raw ?? [];
  if (!samples) return <p className="muted">No launch has finished, so there is no time to show.</p>;
  return (
    <figure className="latency">
      {low ? (
        <div className="strip dots" data-testid="dots" role="img" aria-label={`Single loads: ${shown.map(ms).join(", ") || "none"}`}>
          {shown.map((each, index) => (
            <i key={index} className="dot" data-over={each > SLO_MS ? "" : undefined} data-tip={ms(each)} style={{ ...at(each), top: `${20 + (index % 4) * 20}%` }} />
          ))}
          <b className="target" style={at(SLO_MS)} />
        </div>
      ) : p50 !== null && p95 !== null && p99 !== null && (
        <div className="strip" data-testid="p99-bar" role="img" aria-label={`Half within ${ms(p50)}, 95% within ${ms(p95)}, 99% within ${ms(p99)}`}>
          <i className="spread" data-over={p99 > SLO_MS ? "" : undefined} data-tip={`p50 to p99: ${ms(p50)} to ${ms(p99)}`} style={{ ...at(p50), width: `${Math.max(0.8, position(p99) - position(p50))}%` }} />
          {([["p50", p50], ["p95", p95], ["p99", p99]] as const).map(([name, value]) => <i key={name} className="stop" data-tip={`${name}: within ${ms(value)}`} style={at(value)} />)}
          <b className="target" style={at(SLO_MS)} />
        </div>
      )}
      <div className="scale" aria-hidden="true">{TICKS.map((tick) => <span key={tick} style={at(tick)}>{tick === SLO_MS ? "10 s target" : ms(tick)}</span>)}</div>
      {low && (
        <figcaption>
          &lt; 30 samples, showing raw launches{shown.length < samples && ` (${shown.length} of ${count(samples)})`}
        </figcaption>
      )}
    </figure>
  );
}

export interface Part { key: string; label: string; value: number }

export function SplitBar({ parts, label, unit }: { parts: Part[]; label: string; unit: (value: number) => string }) {
  const sum = parts.reduce((all, { value }) => all + value, 0);
  return (
    <div className="split-bar">
      <div className="bar" role="img" aria-label={`${label}: ${parts.map((part) => `${part.label} ${unit(part.value)}`).join(", ")}`}>
        {parts.filter(({ value }) => value > 0).map(({ key, label: name, value }) => (
          <i key={key} data-part={key} data-tip={`${name}: ${unit(value)}, ${Math.round((value / sum) * 100)}%`} style={{ flexGrow: value }} />
        ))}
      </div>
      <ul className="legend">{parts.map(({ key, label: name, value }) => <li key={key}><i data-part={key} />{name} <b>{unit(value)}</b></li>)}</ul>
    </div>
  );
}

export const CacheSplit = ({ cache }: { cache: Numbers["cache"] }) => (Object.values(cache).some(Boolean) ? (
  <SplitBar label="State of the device cache" unit={count} parts={[
    { key: "hit", label: "Warm", value: cache.hit }, { key: "partial", label: "Partial", value: cache.partial },
    { key: "miss", label: "Cold", value: cache.miss }, { key: "evicted", label: "Evicted", value: cache.evicted },
  ]} />
) : <p className="muted">No load said whether its files were in the device cache.</p>);

const flatten = (spans: Span[]): Span[] => spans.flatMap((span) => [span, ...(span.children ?? [])]);

/** What the page wrote down before it failed, oldest first, with the last thing it did at the end. */
function CrashDetails({ event }: { event: Shown }) {
  const { error_detail: detail, failed_asset: asset, stack, breadcrumbs, device } = event.forensics ?? {};
  const played = event.evidence?.play_ms;
  if (!event.forensics && played === undefined) return null;
  const all = [detail, asset && `Failed file: ${asset}`, stack, breadcrumbs?.join("\n"), device && `Device: ${device}`].filter(Boolean).join("\n\n");
  return (
    <section className="crash" aria-label="Crash details">
      <header><h4>Crash details</h4>{all && <Copy text={all} label="Copy details" />}</header>
      {detail && <p className="crash-error">{detail}</p>}
      <dl className="facts">
        {asset && <div><dt>Failed file</dt><dd className="mono">{asset}</dd></div>}
        {played !== undefined && <div><dt>Played for</dt><dd>{ms(played)}</dd></div>}
        {device && <div><dt>Device</dt><dd className="mono">{device}</dd></div>}
      </dl>
      {stack && <div><h5>Stack</h5><pre tabIndex={0} role="group" aria-label="Stack, scrolls sideways">{stack}</pre></div>}
      {breadcrumbs && breadcrumbs.length > 0 && (
        <div><h5>Before it failed</h5>
          <ol className="crumbs">{breadcrumbs.map((crumb, index) => {
            const [, when, what] = /^(\+[\d.]+s) (.*)$/.exec(crumb) ?? ["", "", crumb];
            return <li key={index} data-bad={/^(?:res-fail|error|rejection|console\.error|webgl-lost|failed|crash)\b/.test(what) ? "" : undefined}><time>{when}</time><span>{what}</span></li>;
          })}</ol>
        </div>
      )}
    </section>
  );
}

export function LaunchView({ launch }: { launch: Launch }) {
  const { report, spans, marks, events, apart, timed } = launch;
  const all = flatten(spans);
  const kinds = new Set(all.map(({ kind }) => kind));
  const requests = [...new Set(events.flatMap(({ request_id: id }) => id ?? []))];
  const errors = [...new Set(events.flatMap(({ error_class: error, error_type: type }) => (error ? [type ? `${plain(error)} (${type})` : plain(error)] : [])))];
  const cache = report?.cache;
  const crash = events.findLast(({ forensics }) => forensics) ?? events.findLast(({ outcome }) => outcome === "killed");
  return (
    <section className="launch" aria-label={`Launch ${launch.trace}`}>
      <header>
        <h3>{report ? subject(report) : "Only the API saw this load"}</h3>
        {cache && <span className="chip" data-cache={cache}>cache {plain(cache)}</span>}
        <span className="chip mono">{buildLabel(report?.build ?? events.find(({ build }) => build)?.build)}</span>
        {report && !report.verified && <span className="chip">signed out</span>}
      </header>
      {crash && <CrashDetails event={crash} />}
      <div className="scroll" tabIndex={0} role="group" aria-label="Timeline, scrolls sideways">
        <Waterfall aria-label="Timeline of the load" items={spans} defaultExpanded={spans.filter(({ children }) => children).map(({ value }) => value)}
          format={(time: number) => ms(time)}
          getBarLabel={(_, { start, duration }) => `starts at ${start}, takes ${duration}`}>
          <WaterfallHeaderRow>
            <WaterfallColumnHeader>Step</WaterfallColumnHeader>
            <WaterfallColumnHeader>Took</WaterfallColumnHeader>
            <WaterfallColumnHeader aria-label="Timeline">
              <WaterfallAxis maxTicks={5} />
              {marks.map(({ at: time, label, bad }, index) => <WaterfallMark key={index} time={time} data-bad={bad ? "" : undefined}><span>{label}</span></WaterfallMark>)}
            </WaterfallColumnHeader>
          </WaterfallHeaderRow>
          {all.map(({ value, label, duration, kind, failed, note, children }) => (
            <WaterfallRow key={value} value={value} data-kind={kind} data-failed={failed ? "" : undefined}>
              <WaterfallRowHeader title={label}>
                {children && <WaterfallIndicator aria-label={`Show the parts of ${label}`}><ChevronRight aria-hidden="true" /></WaterfallIndicator>}
                {note && <em>{note}</em>}<span>{label}</span>
              </WaterfallRowHeader>
              <WaterfallCell>{ms(duration)}</WaterfallCell>
              <WaterfallBar />
            </WaterfallRow>
          ))}
        </Waterfall>
      </div>
      <ul className="legend">
        {report && <li><i data-part="stage" />Page</li>}
        {kinds.has("api") && <li><i data-part="api" />API</li>}
        {kinds.has("fridge") && <li><i data-part="fridge" />Fridge</li>}
      </ul>
      <dl className="facts">
        <div><dt>Ended</dt><dd>{report ? `${plain(report.outcome ?? String(report.status))} at ${clock(report.at)}` : "not reported"}</dd></div>
        <div><dt>Error</dt><dd>{errors.join(", ") || "none"}</dd></div>
        <div><dt>Trace</dt><dd className="mono">{launch.trace}</dd></div>
        {requests.length > 0 && <div><dt>Requests</dt><dd className="mono">{requests.join(" ")}</dd></div>}
        {report?.parent_trace && <div><dt>Reload of</dt><dd className="mono">{report.parent_trace}</dd></div>}
      </dl>
      {apart.length > 0 && <p className="muted">{plural(apart.length, "more request")} came over a minute before or after: {apart.map(({ route, at: time, duration_ms: took }) => `${route} at ${clock(time)}, ${ms(took)}`).join("; ")}</p>}
      {report && !timed && <p className="muted">This page does not time its stages, so the load is one bar.</p>}
      {report && kinds.size > 1 && <p className="muted">Page and API times come from two clocks, so bars can be a little apart.</p>}
    </section>
  );
}

export function Launches({ events }: { events: Shown[] }) {
  const launches = launchesOf(events);
  return <>{launches.map((launch) => <LaunchView key={launch.trace} launch={launch} />)}</>;
}

export const Sha = ({ sha }: { sha: string | null }) => <span className="mono" title={sha ?? undefined}>{short(sha)}</span>;

export const Section = ({ title, aside, children, wide }: { title: string; aside?: ReactNode; children: ReactNode; wide?: boolean }) => (
  <section className="panel" data-wide={wide ? "" : undefined}><header><h2>{title}</h2>{aside && <span className="muted">{aside}</span>}</header>{children}</section>
);

export const isTyping = (event: KeyboardEvent) => event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey
  || document.querySelector("dialog[open], [role=dialog]:popover-open") !== null
  || (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable], [role=dialog]") !== null);
