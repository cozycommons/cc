import { createAgent, registerTools } from '@ui-sdk/react/agent';

export function registerVitalTools() {
  if (!globalThis.document?.modelContext) return () => {};
  return registerTools(createAgent(), { allow: (step) => !step.confirm || window.confirm(step.confirm) });
}
