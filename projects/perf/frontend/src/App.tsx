import { Button } from "@ui-sdk/react/button";
import {
  Command, CommandEmpty, CommandGroup, CommandGroupLabel, CommandInput, CommandItem, CommandList,
} from "@ui-sdk/react/command";
import { Dialog, DialogBackdrop, DialogContent, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog";
import { Gauge, Inbox as InboxIcon, LogOut, Refrigerator, ScanLine, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { decodePhotoCode, suggestPhotoCodes } from "../../../../packages/cozy-perf/src/photoCode.mjs";
import { RequestError, saveStatus, signOut, useRole, useSnapshot } from "./api";
import { Codes } from "./Codes";
import { Compute, TAIL_SAYS } from "./Compute";
import { clock, count, plain } from "./format";
import { Inbox, isOpen } from "./Inbox";
import { pathOf, useRoute, type Go, type View } from "./route";
import { Slos } from "./Slos";
import { useTail } from "./tail";
import type { Issue, IssueStatus } from "./types";

const NAV: { view: View; label: string; Icon: typeof Gauge }[] = [
  { view: "inbox", label: "Inbox", Icon: InboxIcon },
  { view: "codes", label: "Codes", Icon: ScanLine },
  { view: "slos", label: "SLOs", Icon: Gauge },
  { view: "fridge", label: "Fridge & Compute", Icon: Refrigerator },
];
const isView = (value: string): value is View => NAV.some(({ view }) => view === value);
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

function Palette({ issues, go }: { issues: Issue[]; go: Go }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const words = query.trim().toLowerCase();
  const code = decodePhotoCode(query);
  const codes = code.ok && code.normalized ? [code.normalized] : words.startsWith("cz") ? suggestPhotoCodes(query, 5) : [];
  const asked = /^(?:perf-?)?([1-9]\d{0,8})$/.exec(words)?.[1];
  const matches = (text: string) => text.toLowerCase().includes(words);
  const views = codes.length ? [] : NAV.filter(({ label }) => matches(label));
  const found = codes.length ? [] : issues.filter(({ id, title }) => (asked ? id === `PERF-${asked}` : matches(`${id} ${title}`))).slice(0, 12);
  const other = asked && !found.length ? `PERF-${asked}` : null;

  const change = (next: boolean) => { setOpen(next); setQuery(""); };
  const run = (value: string) => {
    change(false);
    if (isView(value)) go({ view: value, id: null });
    else if (value.startsWith("CZ-")) go({ view: "codes", id: value });
    else go({ view: "inbox", id: value });
  };
  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogTrigger shortcut="mod+k" className="search" aria-label="Search and commands"><Search aria-hidden="true" /><span>Search</span><kbd>{isMac ? "⌘" : "Ctrl"} K</kbd></DialogTrigger>
      <DialogBackdrop />
      <DialogContent className="palette">
        <DialogTitle className="sr-only">Search and commands</DialogTitle>
        <Command filter={false} query={query} onQueryChange={setQuery} onAction={run}>
          <CommandInput aria-label="Find a view, an issue or a photo code" placeholder="View, PERF-12 or CZ-XXXX-XXXX" />
          <CommandEmpty>Nothing fits. Try an issue number or a photo code.</CommandEmpty>
          <CommandList>
            {codes.length > 0 && (
              <CommandGroup><CommandGroupLabel>{code.ok ? "Photo code" : "Did they mean"}</CommandGroupLabel>
                {codes.map((each) => <CommandItem key={each} value={each}><ScanLine aria-hidden="true" /><b className="mono">{each}</b><span>Open the load</span></CommandItem>)}
              </CommandGroup>
            )}
            {views.length > 0 && (
              <CommandGroup><CommandGroupLabel>Views</CommandGroupLabel>
                {views.map(({ view, label, Icon }) => <CommandItem key={view} value={view}><Icon aria-hidden="true" /><span>{label}</span></CommandItem>)}
              </CommandGroup>
            )}
            {(found.length > 0 || other) && (
              <CommandGroup><CommandGroupLabel>Issues</CommandGroupLabel>
                {found.map(({ id, title }) => <CommandItem key={id} value={id}><b className="mono">{id}</b><span>{title}</span></CommandItem>)}
                {other && <CommandItem value={other}><b className="mono">{other}</b><span>Open this issue</span></CommandItem>}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}

interface Notice { text: string; undo?: () => void }

export function App() {
  const [route, go] = useRoute();
  const { data: snapshot, error, checkedAt, answer, askedAt, loading, refresh } = useSnapshot();
  const tail = useTail();
  const role = useRole();
  const [changes, setChanges] = useState<Record<string, { status: IssueStatus; at: number }>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const say = useCallback((text: string, undo?: () => void) => {
    setNotice({ text, undo });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setNotice(null), 8000);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);

  // A change made after the summary was asked for is newer than what the summary says.
  const statusNow = useCallback((id: string) => (changes[id]?.at >= askedAt ? changes[id].status : undefined), [changes, askedAt]);
  const issues = useMemo(() => [...(snapshot?.issues ?? []), ...(snapshot?.closed ?? [])]
    .map((issue) => ({ ...issue, status: statusNow(issue.id) ?? issue.status }))
    .sort((a, b) => b.impact_score - a.impact_score), [snapshot, statusNow]);
  const counted = Object.entries(snapshot?.statuses ?? {}).filter(([status]) => status !== "resolved" && status !== "muted").reduce((all, [, each]) => all + each, 0);
  const before = [...(snapshot?.issues ?? []), ...(snapshot?.closed ?? [])].filter(isOpen).length;
  const open = counted + issues.filter(isOpen).length - before;

  const setStatus = useCallback(async (issue: Pick<Issue, "id" | "status">, status: IssueStatus) => {
    try {
      const saved = await saveStatus(issue.id, status);
      setChanges((all) => ({ ...all, [issue.id]: { status, at: Date.now() } }));
      const undo = async () => {
        try {
          await saveStatus(issue.id, issue.status);
          setChanges((all) => ({ ...all, [issue.id]: { status: issue.status, at: Date.now() } }));
          say(`${issue.id} is ${plain(issue.status)} again.`);
        } catch (cause) {
          say(cause instanceof RequestError ? cause.message : "Could not undo it. Try again.");
        }
      };
      say(`${issue.id} is now ${plain(status)}.`, () => void undo());
      return saved;
    } catch (cause) {
      say(`${issue.id} was not changed. ${cause instanceof RequestError ? cause.message : "Check your connection."}`);
      return null;
    }
  }, [say]);

  useEffect(() => {
    const paste = (event: ClipboardEvent) => {
      if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable]")) return;
      const found = decodePhotoCode(/CZ-?\w{4}-?\w{4}/i.exec(event.clipboardData?.getData("text") ?? "")?.[0] ?? "");
      if (found.ok && found.normalized) go({ view: "codes", id: found.normalized });
    };
    addEventListener("paste", paste);
    return () => removeEventListener("paste", paste);
  }, [go]);
  useEffect(() => { document.title = `${route.id ?? NAV.find(({ view }) => view === route.view)?.label} · Perf`; }, [route]);

  return (
    <div className="shell">
      <a className="skip" href="#main">Skip to content</a>
      <div className="rail">
        <div className="brand"><img src="/icon.svg" alt="" width="22" height="22" /><b>Perf</b></div>
        <Palette issues={issues} go={go} />
        <nav aria-label="Views">
          {NAV.map(({ view, label, Icon }) => (
            <a key={view} href={pathOf({ view, id: null })} aria-current={route.view === view ? "page" : undefined} onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey) return;
              event.preventDefault();
              go({ view, id: null });
            }}>
              <Icon aria-hidden="true" /><span>{label.split(" & ")[0]}{label.includes(" & ") && <span className="rest"> &amp; {label.split(" & ")[1]}</span>}</span>{view === "inbox" && open > 0 && <b className="badge" aria-label={`${open} open`}>{count(open)}</b>}
            </a>
          ))}
        </nav>
        <div className="rail-foot">
          <button type="button" className="live" data-state={error ? "waiting" : tail.state} onClick={() => void refresh()} title={checkedAt ? `Summary checked at ${clock(new Date(checkedAt).toISOString())}. Click to check now.` : undefined}
            data-answer={answer ?? undefined} aria-busy={loading}>
            {error ? "Offline" : TAIL_SAYS[tail.state]}
          </button>
          <div className="account"><span>{role ? `Signed in, ${role}` : "Signed in"}</span><Button className="quiet" onClick={() => signOut().catch(() => say("Could not sign out. Try again."))} aria-label="Sign out"><LogOut aria-hidden="true" /><span>Sign out</span></Button></div>
        </div>
      </div>
      <main id="main" tabIndex={-1}>
        {error && <p className="banner" role="alert">{error}{snapshot && " This is the last summary that came in."}</p>}
        {!snapshot && !error && <p className="empty" role="status">Loading the summary…</p>}
        {snapshot && route.view === "inbox" && <Inbox snapshot={snapshot} issues={issues} id={route.id} canEdit={role === "owner" || role === "contributor"} statusNow={statusNow} go={go} setStatus={setStatus} say={say} />}
        {snapshot && route.view === "codes" && <Codes snapshot={snapshot} id={route.id} go={go} />}
        {snapshot && route.view === "slos" && <Slos snapshot={snapshot} />}
        {snapshot && route.view === "fridge" && <Compute snapshot={snapshot} tail={tail} go={go} />}
      </main>
      <div className="notice" role="status">
        {notice && <p>{notice.text}{notice.undo && <Button className="quiet" onClick={() => { notice.undo?.(); setNotice(null); }}>Undo</Button>}</p>}
      </div>
    </div>
  );
}
