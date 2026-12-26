import { Button } from "@ui-sdk/react/button";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { ArrowLeft } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useDetail } from "./api";
import { ago, count, plain, plural, subject, when } from "./format";
import { Command, copyText, isTyping, Launches, Regressed, SeverityBadge, Sha, Spark, StatusChip } from "./parts";
import type { Go } from "./route";
import type { Issue, IssueDetail, IssueStatus, Snapshot } from "./types";

export const isOpen = ({ status }: Pick<Issue, "status">) => status !== "resolved" && status !== "muted";
export const reproOf = (id: string) => `cozy perf repro ${id}`;

const ACTIONS: { label: string; status: IssueStatus; key?: string }[] = [
  { label: "Resolve", status: "resolved", key: "E" },
  { label: "Mute", status: "muted", key: "M" },
  { label: "Needs human", status: "needs_human" },
  { label: "Reopen", status: "new" },
];

interface Props {
  snapshot: Snapshot;
  issues: Issue[];
  id: string | null;
  canEdit: boolean;
  /** What was changed here since the summary was asked for. */
  statusNow: (id: string) => IssueStatus | undefined;
  go: Go;
  setStatus: (issue: Pick<Issue, "id" | "status">, status: IssueStatus) => Promise<IssueDetail | null>;
  say: (text: string) => void;
}

const actionsFor = (issue: Pick<Issue, "status">) => ACTIONS.filter(({ status }) => status !== issue.status && (status === "new" ? !isOpen(issue) : isOpen(issue)));

export function Inbox({ snapshot, issues, id, canEdit, statusNow, go, setStatus, say }: Props) {
  const [shown, setShown] = useState<"open" | "closed">("open");
  // An issue that was just closed stays in its place until you move on, so the list does not jump.
  const rows = issues.filter((issue) => issue.id === id || isOpen(issue) === (shown === "open"));
  const detail = useDetail<{ issue: IssueDetail }>(id && `issues/${id}`, 120);
  const listed = issues.find((issue) => issue.id === id);
  const loaded = detail.data?.issue;
  const any = loaded ?? listed;
  const issue = any && { ...any, status: statusNow(any.id) ?? listed?.status ?? any.status };
  const list = useRef<HTMLUListElement>(null);

  const change = async (status: IssueStatus) => {
    if (!issue) return;
    if (!canEdit) return say("A contributor or owner can change an issue. You can read it.");
    const saved = await setStatus(issue, status);
    if (saved) detail.put({ issue: saved });
  };
  const move = (step: number) => {
    const now = rows.findIndex((row) => row.id === id);
    const next = rows[now < 0 ? (step > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, now + step))];
    if (next) go({ view: "inbox", id: next.id }, true);
  };
  const press = (event: KeyboardEvent) => {
    if (isTyping(event)) return;
    const does: Record<string, () => unknown> = {
      j: () => move(1), k: () => move(-1),
      ...(issue && {
        e: () => (isOpen(issue) ? change("resolved") : say(`${issue.id} is already ${plain(issue.status)}.`)),
        m: () => (isOpen(issue) ? change("muted") : say(`${issue.id} is already ${plain(issue.status)}.`)),
        r: async () => say(await copyText(reproOf(issue.id)) ? `Copied ${reproOf(issue.id)}` : "Could not copy. Select the command and copy it."),
        Escape: () => go({ view: "inbox", id: null }, true),
      }),
    };
    if (!does[event.key]) return;
    event.preventDefault();
    void does[event.key]();
  };
  useEffect(() => {
    addEventListener("keydown", press);
    return () => removeEventListener("keydown", press);
  });
  useEffect(() => { list.current?.querySelector("[aria-current=true]")?.scrollIntoView({ block: "nearest" }); }, [id]);

  return (
    <div className="split" data-open={id ? "" : undefined}>
      <section className="list-pane" aria-label="Issues">
        <header className="pane-head">
          <h1>Inbox</h1>
          <SegmentedControl aria-label="Which issues" value={shown} onValueChange={(value) => setShown(value === "closed" ? "closed" : "open")}>
            <SegmentedControlItem value="open">Open</SegmentedControlItem>
            <SegmentedControlItem value="closed">Closed</SegmentedControlItem>
          </SegmentedControl>
          <span className="muted sorted">Most impact first</span>
        </header>
        {rows.length === 0 && (
          <p className="empty">{shown === "open" ? "Nothing needs attention. New issues appear here on their own." : "No issue has been resolved or muted yet."}</p>
        )}
        <ul className="issues" ref={list}>
          {rows.map((row) => (
            <li key={row.id}>
              <button type="button" className="issue" aria-current={row.id === id} data-closed={isOpen(row) ? undefined : ""} onClick={() => go({ view: "inbox", id: row.id }, id !== null)}>
                <SeverityBadge severity={row.severity} />
                <span className="what">
                  <span className="title">{row.title}</span>
                  <span className="meta">
                    <b className="mono">{row.id}</b>
                    <Regressed times={row.reopened_count} />
                    {row.status !== "new" && <StatusChip status={row.status} />}
                    <span className="mono shas"><Sha sha={row.first_seen_sha} /> to <Sha sha={row.last_seen_sha} /></span>
                    <span>{ago(row.last_seen_at)}</span>
                  </span>
                </span>
                <Spark counts={row.recent} />
                <span className="figure"><b>{count(row.affected)}</b>{row.affected === 1 ? "user" : "users"}</span>
                <span className="figure impact"><b>{count(row.impact_score)}</b>impact</span>
              </button>
            </li>
          ))}
        </ul>
        <footer className="keys" aria-label="Keyboard shortcuts">
          <span><kbd>J</kbd><kbd>K</kbd> move</span><span><kbd>E</kbd> resolve</span><span><kbd>M</kbd> mute</span><span><kbd>R</kbd> copy repro</span><span><kbd>Esc</kbd> close</span>
        </footer>
      </section>
      <aside className="inspector" aria-label="Issue">
        {!id && <p className="empty">Choose an issue to see its evidence, or press <kbd>J</kbd>.</p>}
        {id && <Button className="quiet back" onClick={() => go({ view: "inbox", id: null }, true)}><ArrowLeft aria-hidden="true" />Issues</Button>}
        {id && !issue && (detail.error ? <p className="empty" role="alert">{id}: {detail.error}</p> : <p className="empty" role="status">Loading {id}…</p>)}
        {issue && <Evidence issue={issue} snapshot={snapshot} canEdit={canEdit} change={change} go={go} error={detail.error} />}
      </aside>
    </div>
  );
}

const hasEvidence = (issue: Issue | IssueDetail): issue is IssueDetail => "reports" in issue;

function Evidence({ issue, snapshot, canEdit, change, go, error }: {
  issue: Issue | IssueDetail; snapshot: Snapshot; canEdit: boolean; change: (status: IssueStatus) => Promise<void>; go: Go; error: string;
}) {
  const full = hasEvidence(issue) ? issue : null;
  const sha = full?.resolved_sha ?? snapshot.builds[0]?.sha ?? issue.last_seen_sha;
  const good = full?.regression?.last_good;
  return (
    <article className="evidence">
      <header>
        <div className="meta"><b className="mono">{issue.id}</b><SeverityBadge severity={issue.severity} /><StatusChip status={issue.status} /><Regressed times={issue.reopened_count} /></div>
        <h2>{issue.title}</h2>
      </header>
      {canEdit ? (
        <div className="actions">
          {actionsFor(issue).map(({ label, status, key }) => (
            <Button key={status} data-primary={status === "resolved" ? "" : undefined} onClick={() => change(status)}>{label}{key && <kbd>{key}</kbd>}</Button>
          ))}
        </div>
      ) : <p className="muted">You can read this. A contributor or owner can change it.</p>}
      <div className="commands">
        <Command text={reproOf(issue.id)} />
        {sha && <Command text={`cozy perf verify ${issue.id} --sha ${sha.slice(0, 12)}`} />}
      </div>
      <dl className="facts">
        <div><dt>Where</dt><dd>{subject(issue)} <span className="muted">{issue.app}, {issue.surface}</span></dd></div>
        <div><dt>Error</dt><dd>{plain(issue.error_class)}{issue.stage && ` in ${plain(issue.stage)}`}</dd></div>
        <div><dt>Affected</dt><dd>{plural(issue.affected, "user")}, {plural(issue.event_count, "event")}</dd></div>
        <div><dt>Impact</dt><dd>{count(issue.impact_score)}</dd></div>
        <div><dt>First seen</dt><dd>{when(issue.first_seen_at)}, <Sha sha={issue.first_seen_sha} /></dd></div>
        <div><dt>Last seen</dt><dd>{when(issue.last_seen_at)}, <Sha sha={issue.last_seen_sha} /></dd></div>
        {good && <div><dt>Last good</dt><dd>{when(good.at)}, <Sha sha={good.build} /></dd></div>}
      </dl>
      <h3>Last 24 hours</h3>
      <Spark counts={issue.recent} tall />
      {error && <p role="alert">{error}</p>}
      {!full && !error && <p className="muted" role="status">Loading the evidence…</p>}
      {full && full.photo_codes.length > 0 && (
        <><h3>Photo codes</h3><p className="tags">{full.photo_codes.map((code) => <Button key={code} className="tag" onClick={() => go({ view: "codes", id: code })}>{code}</Button>)}</p></>
      )}
      {full && full.request_ids.length > 0 && <><h3>Requests</h3><ul className="requests mono">{full.request_ids.map((each) => <li key={each}>{each}</li>)}</ul></>}
      {full && (
        <>
          <h3>Sample traces</h3>
          {full.reports.some(({ trace }) => trace) ? <Launches events={full.reports} /> : (
            <ul className="reports">{full.reports.map((report, index) => (
              <li key={index}><span className="mono">{when(report.at)}</span> {plain(report.stage)}, status {report.status}{report.error_type && `, ${report.error_type}`}</li>
            ))}</ul>
          )}
        </>
      )}
    </article>
  );
}
