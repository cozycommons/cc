import { createAgent, registerTools } from '@ui-sdk/react/agent';

export function registerColorfulWebMcp(): (() => void) | null {
  if (typeof document === 'undefined' || !('modelContext' in document)) {
    return null;
  }
  const agent = createAgent();
  return registerTools(agent, {
    allow: (step) => !step.confirm || window.confirm(step.confirm),
  });
}
