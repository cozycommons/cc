import { createAgent, registerTools } from "@ui-sdk/react/agent";

export function registerSproutTools() {
  const doc = globalThis.document as (Document & { modelContext?: unknown }) | undefined;
  if (!doc?.modelContext) return () => {};
  return registerTools(createAgent(), {
    allow: (step) => !step.confirm || window.confirm(step.confirm),
  });
}
