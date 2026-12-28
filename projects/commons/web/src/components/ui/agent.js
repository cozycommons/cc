import { optionalImport } from "../../optionalImport.js"

export { getPageAgent } from "./page-agent"

// Only browsers with WebMCP can use the agent, so only they download it.
export function registerPageAgent(options = { allow: ({ confirm }) => !confirm }) {
  if (!document.modelContext) return () => {}
  let stopped = false
  let unregister
  optionalImport(() => import("./page-agent")).then(({ registerAgentTools }) => {
    if (!stopped) unregister = registerAgentTools(options)
  }).catch(() => { /* The page works without its agent tools. */ })
  return () => {
    stopped = true
    unregister?.()
  }
}
