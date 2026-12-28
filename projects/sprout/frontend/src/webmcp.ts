import { createAgent, registerTools } from "@ui-sdk/react/agent";
import { fridgeApi, sproutApi } from "./api";
import { isSafeFridgeMemberPath } from "./fridgeData";

interface ModelContextTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    untrustedContentHint?: boolean;
    consequentialHint?: boolean;
  };
  execute: (input: Record<string, unknown>) => Promise<unknown>;
}

interface ModelContextLike {
  registerTool?: (tool: ModelContextTool, opts?: { signal?: AbortSignal }) => Promise<void>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function assertObjectInput(input: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (input === undefined && allowedKeys.length === 0) return {};
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Tool input must be an object.");
  }
  const rec = input as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(rec)) {
    if (!allowed.has(key)) {
      throw new Error(`Unexpected parameter: ${key}`);
    }
  }
  return rec;
}

function safeConfirm(message: string): boolean {
  if (typeof window === "undefined" || typeof window.confirm !== "function") {
    return false;
  }
  return window.confirm(message);
}

function formatToolError(err: unknown): { signed_in?: false; error: string; status?: number; code?: string } {
  const status =
    err && typeof err === "object" && "status" in err && typeof err.status === "number" && Number.isFinite(err.status)
      ? err.status
      : undefined;
  const code =
    err && typeof err === "object" && "code" in err && typeof err.code === "string" && err.code
      ? err.code
      : undefined;
  if (status === 401) {
    return {
      signed_in: false,
      error: "Authentication required. Sign in to Sprout first.",
      status: 401,
    };
  }
  const message = err instanceof Error && err.message ? err.message : "Request failed.";
  return {
    error: message,
    ...(status !== undefined ? { status } : {}),
    ...(code !== undefined ? { code } : {}),
  };
}

export function registerSproutTools() {
  const doc = globalThis.document as (Document & { modelContext?: ModelContextLike }) | undefined;
  const ctx = doc?.modelContext;
  if (!ctx) return () => {};

  const unregisterUi = registerTools(createAgent(), {
    allow: (step) => !step.confirm || safeConfirm(step.confirm),
  });

  const controller = new AbortController();
  const customTools: ModelContextTool[] = [
    {
      name: "sprout_progress_summary",
      description:
        "Read-only summary of the signed-in learner's Sprout progress: active language lane, four level lines with whether each was measured, told by the learner or not checked, older level bands, review queue stats, personal corpus count, completed course lessons, and recent tutor sessions.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, untrustedContentHint: false, consequentialHint: false },
      execute: async (input) => {
        assertObjectInput(input, []);
        try {
          const state = await sproutApi.state();
          const completedLessons = Array.isArray(state.completed_lessons) ? state.completed_lessons : [];
          return {
            signed_in: true,
            primary_lane: state.prefs.primary_lane,
            bridge_visible: state.prefs.bridge_visible,
            script_mode: state.prefs.script_mode,
            level_profiles: state.level_profiles,
            levels: state.levels ?? {},
            completed_lessons: completedLessons,
            stats: {
              total_cards: state.stats.total_cards,
              due_cards: state.stats.due_cards,
              mastered_cards: state.stats.mastered_cards,
              total_reviews: state.stats.total_reviews,
              personal_corpus_count: state.stats.personal_corpus_count,
              open_phrase_packs: state.stats.open_phrase_packs,
              completed_lessons: state.stats.completed_lessons ?? completedLessons.length,
            },
            recent_tutor_sessions: state.tutor_sessions.slice(0, 5).map((session) => ({
              id: session.id,
              lane: session.lane,
              title: session.title,
              extracted_count: session.extracted_count,
              created_at: session.created_at,
            })),
          };
        } catch (err) {
          return {
            signed_in: false,
            ...formatToolError(err),
          };
        }
      },
    },
    {
      name: "sprout_fridge_library",
      description:
        "List the signed-in learner's Sprout course libraries published in Cozy Fridge (labels, kinds, member counts, and sizes).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, untrustedContentHint: false, consequentialHint: false },
      execute: async (input) => {
        assertObjectInput(input, []);
        try {
          const items = await fridgeApi.library();
          return {
            items: items.map((item) => ({
              library_id: item.library_id,
              label: item.label,
              kind: item.kind,
              app: item.app,
              member_count: item.member_count,
              bytes: item.bytes,
              published_at: item.published_at,
            })),
          };
        } catch (err) {
          return {
            items: [],
            ...formatToolError(err),
          };
        }
      },
    },
    {
      name: "sprout_fridge_members",
      description:
        "List files in one of the signed-in learner's Sprout Fridge libraries along with their current VPS hot-cache state (cold, queued, filling, hot).",
      inputSchema: {
        type: "object",
        properties: {
          library_id: { type: "string", description: "UUID of the Fridge library from sprout_fridge_library." },
          cursor: { type: "string", description: "Optional pagination cursor from the previous page." },
        },
        required: ["library_id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, untrustedContentHint: true, consequentialHint: false },
      execute: async (input) => {
        const rec = assertObjectInput(input, ["library_id", "cursor"]);
        const libraryId = typeof rec.library_id === "string" ? rec.library_id.trim() : "";
        if (!UUID_RE.test(libraryId)) {
          throw new Error("library_id must be a valid UUID.");
        }
        let cursor: string | undefined;
        if (rec.cursor !== undefined) {
          if (
            typeof rec.cursor !== "string" ||
            rec.cursor.length === 0 ||
            rec.cursor.length > 1024 ||
            hasControlChar(rec.cursor)
          ) {
            throw new Error("cursor must be a non-empty string up to 1024 characters.");
          }
          cursor = rec.cursor;
        }
        try {
          return await fridgeApi.members(libraryId, cursor);
        } catch (err) {
          return {
            members: [],
            next: null,
            ...formatToolError(err),
          };
        }
      },
    },
    {
      name: "sprout_fridge_warm",
      description:
        "Queue one or more Sprout Fridge members (videos, thumbnails, or PDFs) to thaw from Google Drive into the VPS hot cache. Requires user confirmation.",
      inputSchema: {
        type: "object",
        properties: {
          library_id: { type: "string", description: "UUID of the Fridge library." },
          paths: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: 20,
            description: "Relative member paths to warm in the VPS hot cache.",
          },
        },
        required: ["library_id", "paths"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, untrustedContentHint: false, consequentialHint: true },
      execute: async (input) => {
        const rec = assertObjectInput(input, ["library_id", "paths"]);
        const libraryId = typeof rec.library_id === "string" ? rec.library_id.trim() : "";
        if (!UUID_RE.test(libraryId)) {
          throw new Error("library_id must be a valid UUID.");
        }
        if (!Array.isArray(rec.paths)) {
          throw new Error("paths must contain 1 to 20 safe relative member paths.");
        }
        const rawPaths = rec.paths;
        const paths = rawPaths
          .filter((p): p is string => typeof p === "string")
          .map((p) => p.trim())
          .filter(isSafeFridgeMemberPath);
        if (paths.length === 0 || paths.length !== rawPaths.length || paths.length > 20) {
          throw new Error("paths must contain 1 to 20 safe relative member paths.");
        }
        const uniquePaths = Array.from(new Set(paths));
        if (
          !safeConfirm(
            `Thaw ${uniquePaths.length} Sprout file${uniquePaths.length === 1 ? "" : "s"} into the VPS hot cache?`,
          )
        ) {
          return { cancelled: true };
        }
        try {
          return await fridgeApi.warm(libraryId, uniquePaths);
        } catch (err) {
          return {
            items: [],
            ...formatToolError(err),
          };
        }
      },
    },
  ];

  for (const tool of customTools) {
    try {
      void Promise.resolve(ctx.registerTool?.(tool, { signal: controller.signal })).catch(() => {
        // Ignore registration denials when browser WebMCP is disabled.
      });
    } catch {
      // Ignore synchronous registration failures when browser WebMCP is unavailable.
    }
  }

  return () => {
    controller.abort();
    unregisterUi();
  };
}
