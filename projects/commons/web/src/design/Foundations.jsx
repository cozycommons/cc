import React from "react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"

export const COZY_WABI_PALETTE = [
  { name: "Cream", token: "--surface-canvas", hex: "#f9f4ec", role: "--background" },
  { name: "Paper Bright", token: "--paper-bright", hex: "#faf6ee", role: "--card" },
  { name: "Paper", token: "--paper", hex: "#e7dcc5", role: "--muted / --secondary / --commons-well" },
  { name: "Paper Deep", token: "--paper-deep", hex: "#d6c5a7", role: "--commons-track / decorative rules" },
  { name: "Ink", token: "--ink", hex: "#3d2f29", role: "--foreground" },
  { name: "Espresso", token: "--espresso", hex: "#2d2422", role: "--commons-heading" },
  { name: "Moss Dark", token: "--moss-dark", hex: "#465243", role: "--primary / --ring" },
  { name: "Moss", token: "--moss", hex: "#69755a", role: "--chart-1" },
  { name: "Destructive", token: "--destructive", hex: "#923b30", role: "Destructive actions and errors" },
]

const SEMANTIC_ROLES = [
  ["Canvas", "--background", "--foreground"],
  ["Raised card", "--card", "--card-foreground"],
  ["Recessed and muted", "--muted", "--muted-foreground"],
  ["Primary action", "--primary", "--primary-foreground"],
  ["Secondary action", "--secondary", "--secondary-foreground"],
  ["Destructive action", "--destructive", "--destructive-foreground"],
  ["Keyboard focus", "--ring", "--background"],
]

const TYPE_SCALE = [
  ["xs", "12px"], ["sm", "14px"], ["base", "16px"], ["lg", "20px"],
  ["xl", "25px"], ["2xl", "31.25px"], ["3xl", "39px"], ["4xl", "49px"],
]

export default function Foundations({ cozyPreview = false, cozyDark = false }) {
  return (
    <section
      id="foundations"
      aria-labelledby="foundations-title"
      className="space-y-6 border-t border-border pt-10"
    >
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <p className="font-mono text-xs font-semibold uppercase tracking-widest text-muted-foreground">
            Foundations
          </p>
          <h2 id="foundations-title" className="text-3xl font-semibold tracking-tight">
            Cozy Wabi palette &amp; semantic roles
          </h2>
        </div>
        <p className="commons-prose text-base leading-relaxed text-muted-foreground">
          {cozyDark
            ? "Cream text softens charcoal and graphite surfaces. Moss marks primary actions and selection, blue signals updates, and rose marks destructive actions."
            : cozyPreview
              ? "The swatches below show the current preview. The palette lists the original Cozy Wabi colors for reference."
              : "Paper Light is the light canvas, Paper Bright lifts cards and popovers, and Paper fills wells and secondary controls. The Moss scale supplies the interactive colors."}
        </p>
      </div>

      <div className="space-y-3">
        <h3 className="text-xl font-semibold">Semantic Surfaces &amp; Roles</h3>
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {SEMANTIC_ROLES.map(([name, background, foreground]) => (
            <div
              key={background}
              className="rounded-lg border border-border p-3"
              style={{ backgroundColor: `var(${background})`, color: `var(${foreground})` }}
            >
              <dt className="text-sm font-semibold">{name}</dt>
              <dd className="mt-1 break-words font-mono text-xs">
                {background} / {foreground}
              </dd>
            </div>
          ))}
        </dl>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Card className="md:col-span-2">
          <CardHeader>
            <CardTitle className="text-xl">Typography</CardTitle>
            <CardDescription>16px base with a 1.25 scale for larger sizes.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-6 md:grid-cols-2">
            <dl className="space-y-2">
              {[...TYPE_SCALE].reverse().map(([size, pixels]) => (
                <div key={size} className="flex items-baseline justify-between gap-3">
                  <dt className="font-serif" style={{ fontSize: `var(--text-${size})`, lineHeight: "var(--leading-display)" }}>
                    Paper
                  </dt>
                  <dd className="commons-tabular whitespace-nowrap font-mono text-xs text-muted-foreground">{pixels}</dd>
                </div>
              ))}
            </dl>
            <div className="space-y-3">
              <p className="font-mono text-xs uppercase tracking-[var(--tracking-caps)] text-muted-foreground">
                Type specimens
              </p>
              <h4 className="max-w-xs font-serif text-2xl">{cozyPreview ? "Geist headings balance across lines" : "Georgia headings balance across lines"}</h4>
              <p className="commons-prose font-sans">
                {cozyPreview ? "Geist" : "Trebuchet MS"} sets body copy at 16px with 1.55 line height. Prose wraps at up to 65 characters per line, with pretty wrapping to keep the last line readable.
              </p>
              <p className="font-mono text-sm">{cozyPreview ? "System monospace" : "Courier New"} for code and metadata.</p>
              <dl className="commons-tabular grid w-fit grid-cols-[auto_auto] gap-x-4 font-sans text-sm">
                <dt>Morning</dt><dd className="text-right">116.04</dd>
                <dt>Evening</dt><dd className="text-right">181.90</dd>
              </dl>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Surfaces and elevation</CardTitle>
            <CardDescription>Border radii and elevation shadows defined with CSS custom properties.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-1.5 font-mono text-xs text-muted-foreground">
            <p>--radius-card: asymmetric card radius</p>
            <p>--commons-paper-shadow: resting card lift</p>
            <p>--commons-key-shadow: primary &amp; secondary buttons</p>
            <p>--commons-well-shadow: inset inputs &amp; selects</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Agent-ready contract</CardTitle>
            <CardDescription>Vercel UI SDK + WebMCP built into every primitive.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-1.5 text-sm text-muted-foreground">
            <p>
              <code className="text-xs text-foreground">snapshot</code>,{" "}
              <code className="text-xs text-foreground">query</code>, and{" "}
              <code className="text-xs text-foreground">act</code> via{" "}
              <code className="text-xs text-foreground">@ui-sdk/react/agent</code>.
            </p>
            <p>
              <code className="text-xs text-foreground">data-agent-secret</code> redacts personal inputs;{" "}
              <code className="text-xs text-foreground">data-agent-confirm</code> gates destructive actions.
            </p>
          </CardContent>
        </Card>
      </div>
    </section>
  )
}
