import { createAgent, registerTools } from "@ui-sdk/react/agent"

let sharedAgent

export function getPageAgent(options = { allow: ({ confirm }) => !confirm }) {
  sharedAgent ??= createAgent(options)
  return sharedAgent
}

export function registerAgentTools(options) {
  return registerTools(getPageAgent(options), options)
}
