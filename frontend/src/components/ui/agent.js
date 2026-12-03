import { createAgent, registerTools } from "@ui-sdk/react/agent"

let sharedAgent

export function getPageAgent(options = { allow: ({ confirm }) => !confirm }) {
  sharedAgent ??= createAgent(options)
  return sharedAgent
}

export function registerPageAgent(options = { allow: ({ confirm }) => !confirm }) {
  const agent = getPageAgent(options)
  return registerTools(agent, options)
}
