import { useCallback, useEffect, useRef, useState } from "react";
import type { IssueDetail, IssueStatus, Role, Snapshot } from "./types";

const POLL_MS = 60_000;

export class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

const MESSAGES: Record<number, string> = {
  401: "Your sign-in has ended. Reload the page to sign in again.",
  403: "Your account cannot do that here.",
  404: "It is not in this inbox.",
  503: "Perf is busy. It will try again.",
};

async function ask(path: string, init: RequestInit = {}): Promise<Response> {
  // Without a session the edge sends people to sign in, which a fetch must not follow.
  const response = await fetch(`/api/perf/${path}`, { redirect: "manual", ...init });
  if (response.type === "opaqueredirect") throw new RequestError(MESSAGES[401], 401);
  if (!response.ok && response.status !== 304) throw new RequestError(MESSAGES[response.status] ?? "The request failed. Try again.", response.status);
  return response;
}

export async function read<T>(path: string, signal?: AbortSignal): Promise<T> {
  return (await ask(path, { signal })).json();
}

export async function saveStatus(id: string, status: IssueStatus): Promise<IssueDetail> {
  const response = await ask(`issues/${id}/status`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status }) });
  const { issue }: { issue: IssueDetail } = await response.json();
  return issue;
}

export async function signOut() {
  const response = await fetch("/_commons/logout", { method: "POST" });
  if (!response.ok) throw new Error("Could not sign out.");
  location.assign("/");
}

const messageOf = (error: unknown) => (error instanceof RequestError ? error.message : "Perf cannot be reached. Check your connection.");

export interface SnapshotState { data: Snapshot | null; error: string; checkedAt: number | null; answer: "new" | "same" | null; loading: boolean; /** When the shown summary was asked for. */ askedAt: number }

/** The summary, asked for once a minute and only while the page is on screen. */
export function useSnapshot() {
  const [state, setState] = useState<SnapshotState>({ data: null, error: "", checkedAt: null, answer: null, loading: true, askedAt: 0 });
  const etag = useRef<string | null>(null);
  const asked = useRef(0);
  const pending = useRef<Promise<void> | null>(null);

  const refresh = useCallback(() => {
    if (pending.current) return pending.current;
    const askedAt = Date.now();
    asked.current = askedAt;
    setState((before) => ({ ...before, loading: true }));
    pending.current = (async () => {
      try {
        const response = await ask("snapshot", etag.current ? { headers: { "If-None-Match": etag.current } } : {});
        const data: Snapshot | null = response.status === 304 ? null : await response.json();
        etag.current = response.headers.get("ETag") ?? etag.current;
        setState((before) => ({ data: data ?? before.data, error: "", checkedAt: Date.now(), answer: data ? "new" : "same", loading: false, askedAt }));
      } catch (error) {
        setState((before) => ({ ...before, error: messageOf(error), loading: false }));
      } finally {
        pending.current = null;
      }
    })();
    return pending.current;
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const plan = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const wait = asked.current + POLL_MS - Date.now();
      if (wait <= 0) void refresh();
      timer = setTimeout(plan, wait <= 0 ? POLL_MS : wait);
    };
    plan();
    document.addEventListener("visibilitychange", plan);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", plan);
    };
  }, [refresh]);

  return { ...state, refresh };
}

export function useRole(): Role | null {
  const [role, setRole] = useState<Role | null>(null);
  useEffect(() => { read<{ role: Role }>("health").then((who) => setRole(who.role), () => {}); }, []);
  return role;
}

/** Reads a path after a short wait, so that moving fast through a list asks only for where it stops. `put` does nothing once another path is shown. */
export function useDetail<T>(path: string | null, wait = 0) {
  const [state, setState] = useState<{ path: string | null; data: T | null; error: string }>({ path: null, data: null, error: "" });
  useEffect(() => {
    if (!path) return undefined;
    const stop = new AbortController();
    const timer = setTimeout(() => {
      read<T>(path, stop.signal).then(
        (data) => setState({ path, data, error: "" }),
        (error) => { if (!stop.signal.aborted) setState({ path, data: null, error: messageOf(error) }); },
      );
    }, wait);
    return () => { clearTimeout(timer); stop.abort(); };
  }, [path, wait]);
  const current = state.path === path;
  return { data: current ? state.data : null, error: current ? state.error : "", loading: Boolean(path) && !current, put: (data: T) => setState((before) => (before.path === path ? { path, data, error: "" } : before)) };
}
