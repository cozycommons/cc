import React from "react"
import { parse } from "postcss"
import tokensCss from "@cozy/design-system/commons/tokens.css?raw"
import themeCss from "./commons-theme.css?raw"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MemoryRouter } from "react-router-dom"

import DesignIndex from "./DesignIndex.jsx"

function declarations(css, selector, media) {
  const values = {}
  parse(css).walkRules((rule) => {
    if (!rule.selectors.includes(selector)) return
    if (media === undefined ? rule.parent.type !== "root" : rule.parent.params !== media) return
    rule.walkDecls((declaration) => {
      values[declaration.prop] = declaration.value
    })
  })
  return values
}

function resolveColor(values, token) {
  const value = values[token]
  const alias = value?.match(/^var\((--[\w-]+)\)$/)
  if (alias) return resolveColor(values, alias[1])

  expect(value, token).toMatch(/^#[0-9a-f]{6}$/i)
  return value
}

function luminance(hex) {
  const [red, green, blue] = hex.slice(1).match(/../g).map((part) => {
    const channel = Number.parseInt(part, 16) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

const contrastPairs = [
  ["--foreground", "--background", 4.5],
  ["--card-foreground", "--card", 4.5],
  ["--popover-foreground", "--popover", 4.5],
  ["--muted-foreground", "--background", 4.5],
  ["--muted-foreground", "--card", 4.5],
  ["--muted-foreground", "--muted", 4.5],
  ["--primary-foreground", "--primary", 17],
  ["--primary-foreground", "--commons-primary-hover", 4.5],
  ["--primary-foreground", "--commons-primary-active", 4.5],
  ["--secondary-foreground", "--secondary", 4.5],
  ["--accent-foreground", "--accent", 4.5],
  ["--destructive-foreground", "--destructive", 4.5],
  ["--destructive", "--background", 4.5],
  ["--destructive", "--card", 4.5],
  ["--ring", "--background", 3],
  ["--ring", "--card", 3],
  ["--link", "--card", 4.5],
  ["--link", "--background", 4.5],
  ["--on-link-soft", "--link-soft", 4.5],
  ["--success", "--success-soft", 4.5],
  ["--warning", "--warning-soft", 4.5],
  ["--destructive", "--danger-soft", 4.5],
  ["--input", "--card", 3.2],
  ["--input", "--background", 3.2],
  ["--input", "--commons-well", 3],
]

const light = declarations(tokensCss, ":root")
const explicitDark = declarations(tokensCss, '.commons-theme[data-theme="dark"]')
const systemDark = declarations(
  tokensCss,
  '.commons-theme:not([data-theme="light"])',
  "(prefers-color-scheme: dark)"
)

describe("Commons semantic colors", () => {
  it("keeps interaction, action and hover roles distinct", () => {
    expect(explicitDark).toEqual(systemDark)
    expect(resolveColor(light, "--background")).toBe("#F5F0E6")
    expect(resolveColor(light, "--card")).toBe("#FFFFFF")
    const dark = { ...light, ...explicitDark }
    expect(resolveColor(dark, "--background")).toBe("#0B0D12")
    expect(resolveColor(dark, "--card")).toBe("#131720")
    for (const palette of [light, dark]) {
      expect(resolveColor(palette, "--accent")).toBe(palette["--ds-hover"])
      expect(resolveColor(palette, "--ring")).toBe(palette["--ds-link"])
      expect(resolveColor(palette, "--primary")).toBe(palette["--ds-action"])
      expect(resolveColor(palette, "--paper-bright")).toBe(palette["--ds-surface"])
      expect(resolveColor(palette, "--clay")).toBe(palette["--ds-chart-3"])
      expect(resolveColor(palette, "--clay-light")).toBe(palette["--ds-chart-3"])
    }
  })

  it("keeps the Dice palette local and leaves clay to Dice", () => {
    const dice = ".commons-theme:is(.jk-dice, .dice-v2)"
    const day = declarations(themeCss, dice)
    const night = declarations(themeCss, `${dice}[data-theme="dark"]`)
    expect(night).toEqual(declarations(themeCss, `${dice}:not([data-theme="light"])`, "(prefers-color-scheme: dark)"))
    expect(day["--ds-action"]).not.toBe(light["--ds-action"])
    expect(night["--ds-action"]).not.toBe(explicitDark["--ds-action"])
    expect(day).not.toHaveProperty("--clay")
    expect(night).not.toHaveProperty("--clay")
  })

  it.each([
    ["light", light],
    ["dark", { ...light, ...explicitDark }],
  ])("meets WCAG AA contrast in %s mode", (_, values) => {
    for (const [front, back, minimum] of contrastPairs) {
      const first = luminance(resolveColor(values, front))
      const second = luminance(resolveColor(values, back))
      const ratio = (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
      expect(ratio, `${front} on ${back}: ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(minimum)
    }
  })
})

describe("Cozy Commons design system", () => {
  afterEach(() => {
    cleanup()
    window.localStorage.removeItem("cc-design-theme")
  })

  const renderPage = (url = "/design") =>
    render(
      <MemoryRouter initialEntries={[url]}>
        <DesignIndex />
      </MemoryRouter>
    )

  it("switches between component categories and Commons views", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole("tab", { name: "Navigation" }))
    expect(screen.getByText(/Canvas, card, and muted surfaces/)).toBeVisible()

    await user.click(screen.getByRole("tab", { name: "Records" }))
    expect(screen.getByRole("tab", { name: "Records" })).toHaveAttribute(
      "aria-selected",
      "true"
    )
    expect(screen.getByText(/Tabular numbers and concise labels/)).toBeVisible()
  })

  it("honors the theme parameter and ignores obsolete style parameters", () => {
    const { container } = renderPage("/design?theme=dark&style=legacy")
    expect(container.firstChild).toHaveAttribute("data-theme", "dark")
    expect(screen.queryByLabelText("Commons style")).toBeNull()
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
      screen.getByText("Fix the highlighted fields before continuing.")
    ).toBeInTheDocument()

    await user.type(screen.getByLabelText("Your name"), "Mina")
    await user.type(screen.getByLabelText("Email"), "mina@example.com")
    await user.click(screen.getByRole("combobox", { name: "Record type" }))
    await user.click(screen.getByRole("option", { name: "Round" }))
    await user.click(screen.getByLabelText("I understand this is demo data."))
    await user.click(screen.getByRole("button", { name: "Confirm locally" }))

    expect(
      screen.getByText("Demo record saved locally.")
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

    const styles = document.createElement("style")
    styles.textContent = `.commons-theme { --background: ${light["--ds-canvas"]}; }
      .commons-theme[data-theme=dark] { --background: ${explicitDark["--ds-canvas"]}; }`
    document.head.append(styles)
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

      async function readCatalog() {
        const raw = await tools.get("list_commons_design_components").execute({})
        return raw?.content?.[0]?.text ? JSON.parse(raw.content[0].text) : raw
      }
      const catalog = await readCatalog()
      expect(catalog.theme).toBe("light")
      expect(catalog.palette).toContainEqual(expect.objectContaining({ token: "--background", hex: "#F5F0E6" }))
      expect(screen.getByText("--background").parentElement).toHaveTextContent("#F5F0E6")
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

      const night = await readCatalog()
      expect(night.theme).toBe("dark")
      expect(night.palette).toContainEqual(expect.objectContaining({ token: "--background", hex: "#0B0D12" }))
      expect(screen.getByText("--background").parentElement).toHaveTextContent("#0B0D12")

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
      styles.remove()
      unmount()
      if (original) Object.defineProperty(document, "modelContext", original)
      else delete document.modelContext
    }

    expect(tools.size).toBe(0)
  }, 15000) // About 5 s in the full CI suite; the default 5 s timeout made it flaky.
})
