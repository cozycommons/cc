import { ActionError, createClient } from "@cozy/app/client";
import type app from "../src/app.ts";
import type { Checkin, Rep } from "../src/app.ts";

export const api = createClient<typeof app>();

type Change = { check: Checkin } | { save: Rep } | { remove: Pick<Rep, "session_id" | "n"> };
const read = <T,>(key: string, empty: T): T => {
  try { return JSON.parse(localStorage.getItem(key) ?? "") as T; } catch { return empty; }
};
const write = (key: string, value: unknown) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Storage can be blocked. */ }
};

// Tracks often have poor signal, so every change waits on the phone until the server has it. The queue
// belongs to one account, so a shared phone never sends one person's reps to another.
let owner = "";
let queue: Change[] = [];
let sending: Promise<boolean> | null = null;
const key = () => `cozy-move:queue:${owner}`;

export async function open() {
  try {
    const response = await fetch("/api/move/health");
    if (!response.ok) throw new Error(String(response.status));
    owner = ((await response.json()) as { user_id: string }).user_id;
    write("cozy-move:owner", owner);
  } catch { owner = read("cozy-move:owner", ""); }
  queue = [...read<Change[]>(key(), []), ...queue];
  write(key(), queue);
}

export const waiting = () => queue.length;

async function send() {
  while (queue.length) {
    const [change] = queue;
    try {
      if ("save" in change) await api.saveRep(change.save as Parameters<typeof api.saveRep>[0]);
      else if ("check" in change) await api.saveCheckin(change.check);
      else await api.deleteRep(change.remove);
    } catch (error) {
      // The server will never accept a 400, so keeping it would block everything behind it.
      if (!(error instanceof ActionError) || error.status !== 400) return false;
    }
    queue.shift();
    write(key(), queue);
  }
  return true;
}
export const flush = () => (sending ??= send().finally(() => { sending = null; }));

export function change(next: Change) {
  queue.push(next);
  write(key(), queue);
  return flush();
}

export function checksWithWaiting(saved: Checkin[]) {
  const checks = new Map(saved.map((check) => [`${check.session_id}:${check.moment}`, check]));
  for (const next of queue) if ("check" in next) checks.set(`${next.check.session_id}:${next.check.moment}`, next.check);
  return [...checks.values()];
}

// The saved history with anything still waiting on the phone applied on top.
export function withWaiting(saved: Rep[]) {
  const reps = new Map(saved.map((rep) => [`${rep.session_id}:${rep.n}`, rep]));
  for (const next of queue) {
    if ("save" in next) reps.set(`${next.save.session_id}:${next.save.n}`, next.save);
    else if ("remove" in next) reps.delete(`${next.remove.session_id}:${next.remove.n}`);
  }
  return [...reps.values()];
}
