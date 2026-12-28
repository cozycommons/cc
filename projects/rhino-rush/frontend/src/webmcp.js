// Only browsers with WebMCP can use the agent, so only they download it.
export function registerPageAgent() {
  if (!document.modelContext) return () => {};
  let stopped = false;
  let unregister;
  import('@ui-sdk/react/agent')
    .then(({ createAgent, registerTools }) => {
      if (!stopped) unregister = registerTools(createAgent(), { allow: ({ confirm }) => !confirm });
    })
    .catch(() => {
      // The game works without its agent tools.
    });
  return () => {
    stopped = true;
    unregister?.();
  };
}
