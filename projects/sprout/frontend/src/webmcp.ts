import { createAgent, registerTools } from "@ui-sdk/react/agent";
import { fridgeApi } from "./api";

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

function isSafeMemberPath(raw: string): boolean {
  if (!raw || raw.length > 1024 || raw.startsWith("/") || raw.includes("\\")) return false;
  return !raw.split("/").some((part) => !part || part === "." || part === "..");
}

export function registerSproutTools() {
  const doc = globalThis.document as (Document & { modelContext?: ModelContextLike }) | undefined;
  const ctx = doc?.modelContext;
  if (!ctx) return () => {};

  const unregisterUi = registerTools(createAgent(), {
    allow: (step) => !step.confirm || window.confirm(step.confirm),
  });

  const controller = new AbortController();
  const customTools: ModelContextTool[] = [
    {
      name: "sprout_fridge_library",
      description:
        "List the signed-in learner's Sprout course libraries published in Cozy Fridge (labels, kinds, member counts, and sizes).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, untrustedContentHint: false, consequentialHint: false },
      execute: async () => {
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
        const libraryId = typeof input?.library_id === "string" ? input.library_id.trim() : "";
        if (!UUID_RE.test(libraryId)) {
          throw new Error("library_id must be a valid UUID.");
        }
        const cursor = typeof input?.cursor === "string" && input.cursor.length <= 1024 ? input.cursor : undefined;
        return await fridgeApi.members(libraryId, cursor);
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
        const libraryId = typeof input?.library_id === "string" ? input.library_id.trim() : "";
        if (!UUID_RE.test(libraryId)) {
          throw new Error("library_id must be a valid UUID.");
        }
        const rawPaths = Array.isArray(input?.paths) ? input.paths : [];
        const paths = rawPaths
          .filter((p): p is string => typeof p === "string")
          .map((p) => p.trim())
          .filter(isSafeMemberPath);
        if (paths.length === 0 || paths.length !== rawPaths.length || paths.length > 20) {
          throw new Error("paths must contain 1 to 20 safe relative member paths.");
        }
        if (!window.confirm(`Thaw ${paths.length} Sprout file${paths.length === 1 ? "" : "s"} into the VPS hot cache?`)) {
          return { cancelled: true };
        }
        return await fridgeApi.warm(libraryId, paths);
      },
    },
  ];

  for (const tool of customTools) {
    ctx.registerTool?.(tool, { signal: controller.signal })?.catch(() => {
      // Ignore registration denials when browser WebMCP is disabled.
    });
  }

  return () => {
    controller.abort();
    unregisterUi();
  };
}
