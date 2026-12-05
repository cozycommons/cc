import React from "react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"

const PALETTE = [
  { name: "Paper", token: "--paper", hex: "#e7dcc5", role: "--background" },
  { name: "Paper Light", token: "--paper-light", hex: "#f2eadb", role: "--card" },
  { name: "Ink", token: "--ink", hex: "#3d2f29", role: "--foreground" },
  { name: "Espresso", token: "--espresso", hex: "#2d2422", role: "dark --background" },
  { name: "Moss Dark", token: "--moss-dark", hex: "#465243", role: "--primary" },
  { name: "Clay Light", token: "--clay-light", hex: "#d68b61", role: "--secondary" },
  { name: "Clay", token: "--clay", hex: "#b76845", role: "--chart-2 / focus" },
  { name: "Moss", token: "--moss", hex: "#69755a", role: "--chart-1" },
  { name: "Walnut", token: "--walnut", hex: "#694b36", role: "--chart-3" },
  { name: "Blue Dusk", token: "--blue-dusk", hex: "#6e7b7e", role: "--chart-4" },
  { name: "Amber", token: "--amber", hex: "#d39155", role: "lamplight" },
  { name: "Butter", token: "--butter", hex: "#f0c477", role: "dark --ring" },
]

export { PALETTE as COZY_WABI_PALETTE }

export default function Foundations() {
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
        <p className="max-w-md text-sm text-muted-foreground">
          Warm paper, espresso ink, moss, and clay map directly onto shadcn CSS variables so every primitive inherits the palette in both light and dark modes.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {PALETTE.map((swatch) => (
          <Card key={swatch.token} className="gap-3 py-3.5">
            <CardContent className="flex items-center gap-3 px-4">
              <span
                aria-hidden="true"
                className="size-10 shrink-0 rounded-lg border border-border shadow-xs"
                style={{ backgroundColor: swatch.hex }}
              />
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-foreground">{swatch.name}</p>
                <p className="truncate font-mono text-xs text-muted-foreground">
                  {swatch.token} · {swatch.hex}
                </p>
                <p className="truncate font-mono text-[11px] text-muted-foreground">
                  {swatch.role}
                </p>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Typography</CardTitle>
            <CardDescription>Editorial serif headings, legible sans body, mono metadata.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <p style={{ fontFamily: "var(--serif)" }} className="text-lg font-semibold">
              Georgia — Cozy Commons headings
            </p>
            <p className="text-muted-foreground">
              Trebuchet MS — Warm, steady interface copy
            </p>
            <p className="font-mono text-xs text-muted-foreground">
              Courier New — Tokens, timestamps, and metrics
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Tactile surfaces</CardTitle>
            <CardDescription>Hand-cut radii and keycap shadows via CSS custom properties.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-1.5 font-mono text-xs text-muted-foreground">
            <p>--radius-card: organic paper edge</p>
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
