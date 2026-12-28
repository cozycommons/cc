import type { IssueStatus } from "../../src/contract";
import type { detail, summarize } from "../../src/issues";
import type { Shown } from "../../src/rows";
import type { THAW_PHASES } from "../../src/stages";

export type { IssueStatus, Shown };
export type Issue = ReturnType<typeof summarize>;
export type IssueDetail = ReturnType<typeof detail>;
export type Role = "member" | "contributor" | "owner";

export interface Numbers {
  launches: number;
  samples: number;
  low_sample: boolean;
  p50_ms: number | null;
  p95_ms: number | null;
  p99_ms: number | null;
  stuck: number;
  errors: number;
  reloads: number;
  rage_reloads: number;
  cache: { hit: number; partial: number; miss: number; evicted: number };
}
export interface Target extends Numbers { app: string; surface: string | null; name: string | null; raw_ms?: number[] }
export interface Spread { p50_ms: number | null; p95_ms: number | null }
export interface RequestCounts { slow_request: number; server_error: number; shed_request: number }

export interface Snapshot {
  built_at: string;
  slo_ms: number;
  today: {
    day: string; row_writes: number; row_write_limit: number; accepted: number; successes: number; sampling: boolean;
    dropped: Record<string, number>;
  };
  statuses: Partial<Record<IssueStatus, number>>;
  issues: Issue[];
  closed: Issue[];
  apps: Target[];
  surfaces: Target[];
  last_day: Target[];
  hours: (Numbers & { at: string })[];
  anonymous_last_day: Numbers;
  slow_launches: Shown[];
  incidents: Shown[];
  api: RequestCounts & { routes: (RequestCounts & { route: string; worst_ms: number; last_at: string })[] };
  fridge: { thaws: number; total: Spread; phases: Record<(typeof THAW_PHASES)[number], Spread> };
  partial: boolean;
  builds: { sha: string; first_seen_at: string }[];
}

export interface CodeAnswer { photo_code: string; stage: string; error_class: string; trace_prefix: string; events: Shown[] }
