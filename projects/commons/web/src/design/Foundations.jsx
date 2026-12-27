import React from "react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"

const PALETTE = [
  ["Canvas", "--background", "Page background"],
  ["Card", "--card", "Cards and inputs"],
  ["Muted", "--muted", "Wells and secondary controls"],
  ["Secondary", "--secondary", "Secondary actions"],
  ["Hover", "--accent", "Neutral hover"],
  ["Text", "--foreground", "Body and headings"],
  ["Secondary text", "--muted-foreground", "Supporting copy"],
  ["Primary", "--primary", "Primary actions"],
  ["On primary", "--primary-foreground", "Primary labels"],
  ["Link", "--link", "Links and indicators"],
  ["Focus", "--ring", "Focus rings"],
  ["Border", "--border", "Hairlines"],
  ["Control", "--input", "Input boundaries"],
  ["Success", "--success", "Completed actions"],
  ["Warning", "--warning", "Warnings"],
  ["Destructive", "--destructive", "Errors and destructive actions"],
  ["Selected", "--link-soft", "Selection background"],
  ["On selected", "--on-link-soft", "Selected labels"],
  ["Track", "--commons-track", "Progress tracks"],
  ...[1, 2, 3, 4, 5].map((n) => [`Chart ${n}`, `--chart-${n}`, "Data series"]),
]

export function readPalette(root) {
  const styles = getComputedStyle(root)
  return PALETTE.map(([name, token, role]) => ({
    name, token, role, hex: styles.getPropertyValue(token).trim(),
  }))
}

const TYPE_SCALE = [
  ["xs", "12px"], ["sm", "14px"], ["base", "16px"], ["lg", "20px"],
  ["xl", "25px"], ["2xl", "31.25px"], ["3xl", "39px"], ["4xl", "49px"],
]

export default function Foundations({ palette }) {
  return (
    <section
      id="foundations"
      aria-labelledby="foundations-title"
      className="space-y-6 border-t border-border pt-10"
    >
      <h2 id="foundations-title" className="text-3xl font-semibold tracking-tight">
        Commons palette
      </h2>
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {palette.map(({ name, token, hex, role }) => (
          <div key={token} className="rounded-xl border border-border bg-card p-3">
            <dt className="flex items-center gap-2 text-sm font-semibold">
              <span aria-hidden="true" className="size-6 rounded-md border border-border" style={{ backgroundColor: hex }} />
              {name}
            </dt>
            <dd className="mt-2 text-xs text-muted-foreground">{role}</dd>
            <dd className="mt-1 flex flex-wrap justify-between gap-1 font-mono text-xs">
              <code>{token}</code><span>{hex}</span>
            </dd>
          </div>
        ))}
      </dl>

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
                  <dt className="font-sans" style={{ fontSize: `var(--text-${size})`, lineHeight: "var(--leading-display)" }}>
                    Type
                  </dt>
                  <dd className="commons-tabular whitespace-nowrap font-mono text-xs text-muted-foreground">{pixels}</dd>
                </div>
              ))}
            </dl>
            <div className="space-y-3">
              <h4 className="max-w-xs text-2xl">Geist Variable</h4>
              <p>Body copy uses 16px type with a line height of 1.55. Tabular numbers align comparable values.</p>
              <code className="text-sm">System monospace for code</code>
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
          </CardHeader>
          <CardContent className="space-y-1.5 text-sm text-muted-foreground">
            <p>Badges use 6px corners, controls 8px and cards 12px.</p>
            <p>Menus, dialogs and toasts use <code>--shadow-overlay</code>.</p>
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
