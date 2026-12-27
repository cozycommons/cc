import React from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { ComparisonBar, DataRow, SegmentedControl, Skeleton } from "./system/DataPatterns.jsx"

const PERIODS = [
  { value: "week", label: "Week" },
  { value: "month", label: "Month" },
  { value: "season", label: "Season" },
]

const RECORDS = {
  week: [18, 6],
  month: [64, 28],
  season: [142, 76],
}

export default function DataShowcase() {
  const [period, setPeriod] = React.useState("week")
  const [loading, setLoading] = React.useState(false)
  const [updated, setUpdated] = React.useState(false)
  const timer = React.useRef()

  React.useEffect(() => () => window.clearTimeout(timer.current), [])

  const refresh = () => {
    setLoading(true)
    timer.current = window.setTimeout(() => {
      setLoading(false)
      setUpdated(true)
    }, 1200)
  }

  const [played, remaining] = RECORDS[period]

  return (
    <section
      id="data-patterns"
      aria-labelledby="data-patterns-title"
      className="space-y-6 border-t border-border pt-10"
    >
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <p className="font-mono text-xs font-semibold uppercase tracking-widest text-muted-foreground">
            Data &amp; interaction
          </p>
          <h2 id="data-patterns-title" className="text-3xl font-semibold tracking-tight">
            Data and status patterns
          </h2>
        </div>
        <p className="text-base leading-relaxed max-w-[65ch] [text-wrap:pretty] text-muted-foreground">Interactive examples with sample data</p>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <span className="font-mono text-xs uppercase tracking-wider text-muted-foreground">
              01 / selection &amp; comparison
            </span>
            <Badge variant="muted">Interactive</Badge>
          </CardHeader>
          <CardContent className="space-y-5">
            <SegmentedControl
              label="Record period"
              options={PERIODS}
              value={period}
              onChange={setPeriod}
            />
            <div className="flex items-baseline gap-2">
              <strong className="commons-tabular font-serif text-3xl font-semibold text-foreground">
                {played}
                <span className="text-lg font-normal text-muted-foreground">
                  {" "}
                  / {played + remaining}
                </span>
              </strong>
              <span className="text-sm text-muted-foreground">games played</span>
            </div>
            <ComparisonBar
              label="Schedule completion"
              value={played}
              total={played + remaining}
              leftLabel={`${played} played`}
              rightLabel={`${remaining} remaining`}
            />
            <p className="text-base leading-relaxed max-w-[65ch] [text-wrap:pretty] text-muted-foreground">
              One selection changes the view. Labels keep the bar readable without relying on color.
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <span className="font-mono text-xs uppercase tracking-wider text-muted-foreground">
              02 / expandable rows
            </span>
            <Badge variant="muted">Open a row</Badge>
          </CardHeader>
          <CardContent className="space-y-3">
            <CardTitle className="text-lg">Sample expenses</CardTitle>
            <div className="space-y-2">
              <DataRow title="Groceries" subtitle="3 purchases" value="$84.20">
                <dl className="grid gap-1 text-xs">
                  <div className="flex justify-between">
                    <dt>Market</dt>
                    <dd className="font-mono">$42.00</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>Bakery</dt>
                    <dd className="font-mono">$18.20</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>Corner store</dt>
                    <dd className="font-mono">$24.00</dd>
                  </div>
                </dl>
              </DataRow>
              <DataRow title="Transport" subtitle="2 rides" value="$32.00">
                <dl className="grid gap-1 text-xs">
                  <div className="flex justify-between">
                    <dt>Station → house</dt>
                    <dd className="font-mono">$18.00</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>House → station</dt>
                    <dd className="font-mono">$14.00</dd>
                  </div>
                </dl>
              </DataRow>
              <DataRow title="Dinner" subtitle="Split between 4" value="$96.00">
                <p className="text-xs">$24.00 per person. All four shares are included.</p>
              </DataRow>
            </div>
            <p className="text-base leading-relaxed max-w-[65ch] [text-wrap:pretty] text-muted-foreground">
              A summary stays visible while its supporting details open underneath.
            </p>
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <span className="font-mono text-xs uppercase tracking-wider text-muted-foreground">
              03 / loading &amp; freshness
            </span>
            <Badge variant={loading ? "secondary" : "muted"} className={loading ? "design-status-updating" : undefined}>
              {loading ? "Updating" : "Sample"}
            </Badge>
          </CardHeader>
          <CardContent className="grid gap-6 md:grid-cols-2 md:items-center">
            <div className="space-y-3">
              <CardTitle className="text-lg">Preserve content during refresh</CardTitle>
              <p className="text-base leading-relaxed max-w-[65ch] [text-wrap:pretty] text-muted-foreground">
                Keep the last result during a refresh. Use a skeleton for the first load.
              </p>
              <Button variant="secondary" disabled={loading} onClick={refresh}>
                {loading ? "Refreshing…" : "Preview refresh"}
              </Button>
              <p className="text-sm text-muted-foreground" role="status">
                {loading
                  ? "Fetching sample update…"
                  : updated
                    ? "Sample updated just now."
                    : "Ready to preview."}
              </p>
            </div>

            <div className="rounded-xl border border-border bg-background/70 p-4">
              <div className="mb-3 flex items-center justify-between text-sm">
                <span className="text-muted-foreground">Weekly activity</span>
                <strong className="commons-tabular font-mono text-foreground">24 games</strong>
              </div>
              <div aria-busy={loading}>
                {loading ? (
                  <Skeleton label="Loading sample activity" />
                ) : (
                  <div
                    className="flex h-24 items-end gap-4 pt-2"
                    aria-label="Sample activity: Monday 4, Tuesday 7, Wednesday 5, Thursday 8 games"
                    role="img"
                  >
                    {[
                      { day: "M", value: 4 },
                      { day: "T", value: 7 },
                      { day: "W", value: 5 },
                      { day: "T", value: 8 },
                    ].map((bar, index) => (
                      <div key={`${bar.day}-${index}`} className="flex flex-1 flex-col items-center gap-1.5">
                        <div
                          className="w-full max-w-10 rounded-t-md bg-[var(--chart-1)]"
                          style={{ height: `${bar.value * 9}px` }}
                        />
                        <span className="font-mono text-xs text-muted-foreground">{bar.day}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </CardContent>
        </Card>
      </div>
    </section>
  )
}
