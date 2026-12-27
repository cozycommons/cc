import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { ArrowRight, Bookmark, Check, Moon, Sun, Trash2 } from "lucide-react"
import { Link, useSearchParams } from "react-router-dom"
import { useWebMCP } from "use-webmcp-tool"

import SiteHeader from "@/components/SiteHeader.jsx"
import { registerPageAgent } from "@/components/ui/agent"
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control"
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs"
import { createToaster, ToastViewport } from "@/components/ui/toast"
import { Toggle } from "@/components/ui/toggle"
import "./commons-theme.css"
import DataShowcase from "./DataShowcase.jsx"
import DesignForm from "./DesignForm.jsx"
import Foundations, { readPalette } from "./Foundations.jsx"

const THEME_KEY = "cc-design-theme"

const DESIGN_THEMES = [
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
]

function getInitialTheme() {
  if (typeof window === "undefined") return "light"
  try {
    const stored = window.localStorage.getItem(THEME_KEY)
    if (DESIGN_THEMES.some(({ value }) => value === stored)) return stored
  } catch {
    // Keep default theme when storage is unavailable.
  }
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light"
}

function CoreDemo() {
  const [saved, setSaved] = useState(false)

  return (
    <div className="grid min-w-0 gap-6 lg:grid-cols-[1fr_0.95fr]">
      <div className="space-y-3">
        <h4 className="text-sm font-semibold">Actions &amp; toggles</h4>
        <div className="flex flex-wrap items-center gap-2.5">
          <Button onClick={() => setSaved(true)}>
            Save note <ArrowRight aria-hidden="true" />
          </Button>
          <Button variant="secondary" onClick={() => setSaved(false)}>
            Reset note
          </Button>
          <Button variant="outline" onClick={() => setSaved(true)}>
            Secondary action
          </Button>
          <Toggle
            aria-label="Bookmark note"
            variant="ghost"
            size="icon"
            className="group"
          >
            <Bookmark className="group-data-pressed:fill-current" aria-hidden="true" />
          </Toggle>
        </div>
        <p role="status" className="min-h-5 text-sm text-muted-foreground">
          {saved ? "Note saved locally." : "The note has unsaved changes."}
        </p>
      </div>

      <div className="space-y-3">
        <h4 className="text-sm font-semibold">Card &amp; status badges</h4>
        <Card className="py-4">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 px-4">
            <div>
              <p className="font-semibold text-foreground">Sample match record</p>
              <p className="text-sm text-muted-foreground">Shared workspace</p>
            </div>
            <div className="flex items-center gap-2">
              <Badge variant="default" className="border-transparent bg-[var(--success-soft)] text-[var(--success)]">
                <Check className="size-3" aria-hidden="true" /> Ready
              </Badge>
              <Badge variant="secondary">Commons</Badge>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  )
}

function FeedbackDemo({ toaster }) {
  const triggerRef = useRef(null)
  const [hasNote, setHasNote] = useState(true)

  function restoreNote() {
    setHasNote(true)
    triggerRef.current?.focus()
  }

  function archiveNote() {
    setHasNote(false)
    toaster("Sample note archived", {
      action: { label: "Undo", onAction: restoreNote },
    })
  }

  return (
    <div className="grid max-w-xl gap-4">
      <Card className="py-4">
        <CardContent className="flex flex-wrap items-center justify-between gap-4 px-4">
          <div>
            <p className="font-semibold text-foreground">Sample note</p>
            <p className="text-sm text-muted-foreground">
              {hasNote ? "Active local draft" : "Archived locally"}
            </p>
          </div>

          <AlertDialog
            onOpenChange={(open, details) => {
              if (open && !hasNote) {
                details.cancel()
                restoreNote()
              }
            }}
          >
            <AlertDialogTrigger ref={triggerRef} variant="outline">
              <Trash2 aria-hidden="true" />
              {hasNote ? "Archive note" : "Restore note"}
            </AlertDialogTrigger>
            <AlertDialogBackdrop />
            <AlertDialogContent>
              <AlertDialogTitle>Archive this sample note?</AlertDialogTitle>
              <AlertDialogDescription>
                This local draft moves to the archive. Destructive confirmations are guarded with{" "}
                <code>data-agent-confirm</code> so agents ask a person first.
              </AlertDialogDescription>
              <div className="flex flex-wrap justify-end gap-2">
                <AlertDialogClose variant="outline">Cancel</AlertDialogClose>
                <AlertDialogClose
                  variant="destructive"
                  value="confirm"
                  action={archiveNote}
                  data-agent-confirm="Archive the sample Commons note."
                >
                  Move to archive
                </AlertDialogClose>
              </div>
            </AlertDialogContent>
          </AlertDialog>
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center gap-3">
        <Dialog>
          <DialogTrigger variant="outline">Open dialog</DialogTrigger>
          <DialogBackdrop />
          <DialogContent>
            <DialogTitle>Confirm changes</DialogTitle>
            <DialogDescription>
              Closing this dialog returns focus to the button that opened it.
            </DialogDescription>
            <div className="flex justify-end gap-2">
              <DialogClose variant="outline">Not now</DialogClose>
              <DialogClose
                variant="default"
                onClick={() => toaster("Dialog confirmed locally.")}
              >
                Confirm
              </DialogClose>
            </div>
          </DialogContent>
        </Dialog>

        <Button
          variant="secondary"
          onClick={() => toaster("Sample notification delivered", { type: "success" })}
        >
          Show toast
        </Button>
      </div>
    </div>
  )
}

function NavigationDemo() {
  return (
    <Tabs defaultValue="overview">
      <TabsList aria-label="Commons views">
        <TabsTab value="overview">Overview</TabsTab>
        <TabsTab value="records">Records</TabsTab>
        <TabsTab value="notes">Notes</TabsTab>
      </TabsList>
      <TabsPanel value="overview" className="rounded-xl border border-border bg-card p-4">
        <p className="font-semibold text-foreground">Surface hierarchy</p>
        <p className="mt-1 text-sm text-muted-foreground">
          Canvas, card, and muted surfaces separate content layers so active controls stand out clearly.
        </p>
      </TabsPanel>
      <TabsPanel value="records" className="rounded-xl border border-border bg-card p-4">
        <p className="font-semibold text-foreground">Structured records</p>
        <p className="mt-1 text-sm text-muted-foreground">
          Tabular numbers and concise labels keep numeric rows easy to scan.
        </p>
      </TabsPanel>
      <TabsPanel value="notes" className="rounded-xl border border-border bg-card p-4">
        <p className="font-semibold text-foreground">Notes</p>
        <p className="mt-1 text-sm text-muted-foreground">
          Keyboard arrow keys switch tabs; agents can inspect and switch views directly via snapshot and act.
        </p>
      </TabsPanel>
    </Tabs>
  )
}

const CATEGORIES = [
  {
    value: "core",
    label: "Core",
    title: "Actions and status",
    description: "Button hierarchy, an icon toggle, badges, and a card.",
    render: CoreDemo,
    components: ["Button", "Toggle", "Badge", "Card"],
  },
  {
    value: "forms",
    label: "Forms",
    title: "Local record form",
    description: "Try submitting empty to see inline validation, or fill fields with agent secret protection.",
    render: DesignForm,
    components: ["Field", "Input", "Textarea", "Select", "RadioGroup", "Switch", "Checkbox"],
  },
  {
    value: "feedback",
    label: "Feedback",
    title: "Confirm, dialog, and undo",
    description: "Guarded confirmation dialog with data-agent-confirm, standard modal dialog, and toast notifications.",
    render: FeedbackDemo,
    components: ["AlertDialog", "Dialog", "ToastViewport"],
  },
  {
    value: "navigation",
    label: "Navigation",
    title: "Commons views",
    description: "Arrow keys move between tabs and Tab enters the active panel.",
    render: NavigationDemo,
    components: ["Tabs"],
  },
]

export default function DesignIndex() {
  const [params, setParams] = useSearchParams()
  const [fallbackTheme] = useState(getInitialTheme)
  const requestedTheme = params.get("theme")
  const theme = DESIGN_THEMES.some(({ value }) => value === requestedTheme) ? requestedTheme : fallbackTheme

  function setTheme(value) {
    const next = new URLSearchParams(params)
    next.delete("style")
    next.set("theme", value)
    setParams(next, { replace: true, preventScrollReset: true })
  }

  const root = useRef(null)
  const [palette, setPalette] = useState([])
  useLayoutEffect(() => {
    setPalette(readPalette(root.current))
  }, [theme])
  const [toaster] = useState(() => createToaster())

  useEffect(() => {
    try {
      window.localStorage.setItem(THEME_KEY, theme)
    } catch {
      // Keep in-memory selection when storage is unavailable.
    }
  }, [theme])

  useEffect(() => registerPageAgent(), [])
  useEffect(() => () => toaster.dismiss(), [toaster])

  const catalogTool = useMemo(
    () => ({
      name: "list_commons_design_components",
      description:
        "List Commons design system components, palette tokens, and active theme.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: () => ({
        theme,
        palette,
        categories: CATEGORIES.map(({ label, components }) => ({ label, components })),
      }),
    }),
    [theme, palette]
  )

  useWebMCP(catalogTool)

  return (
    <div
      ref={root}
      className="commons-theme min-h-screen bg-background text-foreground"
      data-theme={theme}
    >
      <div className="mx-auto max-w-5xl px-4 sm:px-6">
        <SiteHeader />
      </div>

      <main className="mx-auto max-w-5xl space-y-12 px-4 py-8 sm:px-6 md:py-12">
        <header className="flex flex-wrap items-end justify-between gap-6 border-b border-border pb-8">
          <div className="max-w-2xl space-y-3">
            <h1 className="text-3xl font-[650] tracking-tight sm:text-4xl">
              Cozy Commons Design System
            </h1>
            <p className="text-base leading-relaxed max-w-[65ch] [text-wrap:pretty] text-muted-foreground">
              Shared shadcn visual primitives and{" "}
              <code className="whitespace-nowrap text-sm text-foreground">@ui-sdk/react</code> controls styled with
              shared semantic tokens, keyboard accessible and operable via WebMCP.
            </p>
            <div className="flex flex-wrap items-center gap-3 pt-1 text-sm">
              <a href="#components" className="font-semibold text-link underline-offset-4 hover:underline">
                Components
              </a>
              <a href="#data-patterns" className="font-semibold text-link underline-offset-4 hover:underline">
                Data patterns
              </a>
              <a href="#foundations" className="font-semibold text-link underline-offset-4 hover:underline">
                Foundations
              </a>
              <Link to="/" className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
                Back to Commons
              </Link>
            </div>
          </div>

          <div className="space-y-1.5">
            <SegmentedControl
              aria-label="Commons theme"
              value={theme}
              onValueChange={setTheme}
            >
              {DESIGN_THEMES.map(({ value, label, Icon }) => (
                <SegmentedControlItem key={value} value={value}>
                  <Icon className="size-4" aria-hidden="true" />
                  <span>{label}</span>
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          </div>
        </header>

        <section id="components" aria-labelledby="components-title" className="space-y-5">
          <h2 id="components-title" className="text-3xl font-semibold tracking-tight">Components</h2>

          <Tabs defaultValue="core" className="rounded-xl border border-border bg-card">
            <TabsList
              aria-label="Component categories"
              className="w-full gap-0 px-2 sm:gap-2 sm:px-4"
            >
              {CATEGORIES.map(({ value, label }) => (
                <TabsTab key={value} value={value}>{label}</TabsTab>
              ))}
            </TabsList>

            {CATEGORIES.map(({ value, title, description, render: Demo }) => (
              <TabsPanel
                key={value}
                value={value}
                keepMounted
                className="mt-0 rounded-b-xl bg-background/50 p-5 sm:p-6"
              >
                <div className="grid min-w-0 gap-6 md:grid-cols-[minmax(11rem,0.28fr)_minmax(0,0.72fr)]">
                  <div className="min-w-0 space-y-1.5">
                    <h3 className="text-xl font-semibold">{title}</h3>
                    <p className="text-base leading-relaxed max-w-[65ch] [text-wrap:pretty] text-muted-foreground">{description}</p>
                  </div>
                  <Demo toaster={toaster} />
                </div>
              </TabsPanel>
            ))}
          </Tabs>
        </section>

        <DataShowcase />

        <Foundations palette={palette} />
      </main>

      <ToastViewport aria-label="Commons design notifications" toaster={toaster} />
    </div>
  )
}
