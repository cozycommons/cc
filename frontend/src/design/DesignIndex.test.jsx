import React from "react"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MemoryRouter } from "react-router-dom"

import DesignIndex from "./DesignIndex.jsx"

describe("Cozy Commons design system", () => {
  afterEach(() => {
    cleanup()
    window.localStorage.removeItem("cc-design-theme")
  })

  const renderPage = () =>
    render(
      <MemoryRouter>
        <DesignIndex />
      </MemoryRouter>
    )

  it("switches between component categories and Commons views", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole("tab", { name: "Navigation" }))
    expect(screen.getByText(/The lamp is a local pool of amber\./)).toBeVisible()

    await user.click(screen.getByRole("tab", { name: "records" }))
    expect(screen.getByRole("tab", { name: "records" })).toHaveAttribute(
      "aria-selected",
      "true"
    )
    expect(screen.getByText(/Dice keeps the friendly arguments\./)).toBeVisible()
  })

  it("changes the comparison with native keyboard selection", async () => {
    const user = userEvent.setup()
    renderPage()

    const week = screen.getByRole("radio", { name: "Week" })
    week.focus()
    await user.keyboard("{ArrowRight}")

    expect(screen.getByRole("radio", { name: "Month" })).toBeChecked()
    expect(screen.getByRole("group", { name: "Schedule completion" })).toHaveTextContent(
      "64 played"
    )
    expect(screen.getByRole("group", { name: "Schedule completion" })).toHaveTextContent(
      "28 remaining"
    )
  })

  it("keeps the previous total visible throughout a refresh", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole("button", { name: "Preview refresh" }))
    expect(screen.getByRole("button", { name: "Refreshing…" })).toBeDisabled()
    expect(screen.getByText("24 games")).toBeVisible()
    expect(screen.getByText("Loading sample activity")).toBeInTheDocument()
    expect(
      await screen.findByText("Sample updated just now.", {}, { timeout: 2500 })
    ).toBeVisible()
    expect(screen.getByRole("button", { name: "Preview refresh" })).toBeEnabled()
  })

  it("keeps the demo form local and validates required fields", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole("tab", { name: "Forms" }))
    await user.click(screen.getByRole("button", { name: "Confirm locally" }))
    expect(
      screen.getByText("A few small details need your attention.")
    ).toBeInTheDocument()

    await user.type(screen.getByLabelText("Your name"), "Mina")
    await user.type(screen.getByLabelText("Email"), "mina@example.com")
    await user.click(screen.getByRole("combobox", { name: "Record type" }))
    await user.click(screen.getByRole("option", { name: "Round" }))
    await user.click(screen.getByLabelText("I understand this is demo data."))
    await user.click(screen.getByRole("button", { name: "Confirm locally" }))

    expect(
      screen.getByText("Confirmed locally — demo record ready; nothing was sent.")
    ).toBeInTheDocument()
  })

  it("opens and closes the local dialog", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole("tab", { name: "Feedback" }))
    await user.click(screen.getByRole("button", { name: "Open dialog" }))
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Not now" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("exposes named UI SDK controls, protects secrets, guards confirmations, and cleans up WebMCP tools", async () => {
    const tools = new Map()
    const original = Object.getOwnPropertyDescriptor(document, "modelContext")
    Object.defineProperty(document, "modelContext", {
      configurable: true,
      value: {
        registerTool: vi.fn(async (tool, { signal } = {}) => {
          tools.set(tool.name, tool)
          signal?.addEventListener("abort", () => tools.delete(tool.name), {
            once: true,
          })
        }),
      },
    })

    const { unmount } = renderPage()

    try {
      await waitFor(() => {
        expect([...tools.keys()].sort()).toEqual([
          "act",
          "list_commons_design_components",
          "query",
          "snapshot",
        ])
      })

      const rawCatalog = await tools.get("list_commons_design_components").execute({})
      const catalog = rawCatalog?.content?.[0]?.text
        ? JSON.parse(rawCatalog.content[0].text)
        : rawCatalog
      expect(catalog.theme).toBe("light")
      expect(catalog.palette.map((item) => item.token)).toContain("--paper")
      expect(catalog.categories.map((cat) => cat.label)).toEqual([
        "Core",
        "Forms",
        "Feedback",
        "Navigation",
      ])

      const snapshot = await tools.get("snapshot").execute({})
      const visible = snapshot.filter((entry) => !entry.offPage && entry.component !== "more")
      for (const entry of visible) {
        expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy()
      }
      expect(visible.map((entry) => entry.label)).toEqual(
        expect.arrayContaining([
          "Commons theme",
          "Component categories",
          "Bookmark note",
          "Record period",
        ])
      )

      let themeChange
      await act(async () => {
        themeChange = tools.get("act").execute({
          steps: [{ ref: "Commons theme", action: "setValue", args: ["dark"] }],
        })
      })
      expect((await themeChange).ok).toBe(true)
      expect(screen.getByRole("radio", { name: "Dark" })).toBeChecked()

      let formSteps
      await act(async () => {
        formSteps = tools.get("act").execute({
          steps: [
            { ref: "Component categories", action: "setValue", args: ["forms"] },
            { ref: "Your name", action: "setValue", args: ["Mina Park"] },
            { ref: "Email", action: "setValue", args: ["mina@example.com"] },
          ],
        })
      })
      const formResult = await formSteps
      expect(formResult.ok, formResult.error?.message).toBe(true)

      const formSnapshot = JSON.stringify(await tools.get("snapshot").execute({}))
      expect(formSnapshot).toContain("Email")
      expect(formSnapshot).not.toContain("mina@example.com")
      expect(formSnapshot).not.toContain("Mina Park")

      let confirmSteps
      await act(async () => {
        confirmSteps = tools.get("act").execute({
          steps: [
            { ref: "Component categories", action: "setValue", args: ["feedback"] },
            { ref: "Archive note", action: "press" },
            { ref: "Move to archive", action: "press" },
          ],
        })
      })
      expect((await confirmSteps).ok).toBe(false)
    } finally {
      unmount()
      if (original) Object.defineProperty(document, "modelContext", original)
      else delete document.modelContext
    }

    expect(tools.size).toBe(0)
  }, 15000) // About 5 s in the full CI suite; the default 5 s timeout made it flaky.
})
