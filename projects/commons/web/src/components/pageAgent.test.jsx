import { act, cleanup, render } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { Checkbox } from "./ui/checkbox"
import { getPageAgent, registerPageAgent } from "./ui/agent"

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
function withModelContext() {
  const registerTool = vi.fn(async () => {})
  Object.defineProperty(document, "modelContext", { configurable: true, value: { registerTool } })
  return registerTool
}
afterEach(() => { cleanup(); delete document.modelContext })

it("does nothing without WebMCP", () => {
  expect(registerPageAgent()).toBeTypeOf("function")
  expect(() => registerPageAgent()()).not.toThrow()
})

it("registers tools that see controls mounted earlier, and removes them on cleanup", async () => {
  const registerTool = withModelContext()
  render(<Checkbox aria-label="Post as task" />)
  const stop = registerPageAgent()
  await vi.waitFor(() => expect(registerTool).toHaveBeenCalled())
  expect(JSON.stringify(await getPageAgent().snapshot())).toContain("Post as task")
  const { signal } = registerTool.mock.calls[0][1]
  expect(signal.aborted).toBe(false)
  stop()
  expect(signal.aborted).toBe(true)
})

it("registers nothing when the page closes before the agent arrives", async () => {
  const registerTool = withModelContext()
  registerPageAgent()()
  await settle()
  expect(registerTool).not.toHaveBeenCalled()
})
