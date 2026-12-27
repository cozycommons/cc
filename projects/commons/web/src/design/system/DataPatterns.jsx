import React from "react"
import { ChevronDown } from "lucide-react"

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  SegmentedControl as UiSegmentedControl,
  SegmentedControlItem,
} from "@/components/ui/segmented-control"
import { Skeleton as UiSkeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

export function SegmentedControl({ label, options, value, onChange }) {
  return (
    <UiSegmentedControl
      aria-label={label}
      value={value}
      onValueChange={onChange}
    >
      {options.map((option) => (
        <SegmentedControlItem key={option.value} value={option.value}>
          {option.label}
        </SegmentedControlItem>
      ))}
    </UiSegmentedControl>
  )
}

export function ComparisonBar({ label, value, total, leftLabel, rightLabel }) {
  const safeTotal = total > 0 ? total : 1
  const percent = Math.max(0, Math.min(100, Math.round((value / safeTotal) * 100)))

  return (
    <div role="group" aria-label={label} className="space-y-2">
      <div className="flex items-center justify-between tabular-nums text-xs font-semibold text-muted-foreground">
        <span>{leftLabel}</span>
        <span>{rightLabel}</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--commons-track)]">
        <div
          className="h-full rounded-full bg-[var(--chart-1)] transition-[width] duration-300 motion-reduce:transition-none"
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  )
}

export function DataRow({ title, subtitle, value, defaultOpen = false, children }) {
  return (
    <Collapsible
      defaultOpen={defaultOpen}
      className="rounded-lg border border-border bg-background/60"
    >
      <CollapsibleTrigger aria-label={`Toggle ${title}`}>
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground">{title}</p>
          {subtitle && <p className="text-xs text-muted-foreground">{subtitle}</p>}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold tabular-nums text-foreground">{value}</span>
          <ChevronDown
            className="size-4 text-muted-foreground transition-transform [[data-open]_&]:rotate-180"
            aria-hidden="true"
          />
        </div>
      </CollapsibleTrigger>
      <CollapsibleContent>{children}</CollapsibleContent>
    </Collapsible>
  )
}

export function Skeleton({ label, className }) {
  return (
    <div role="status" aria-label={label} className={cn("space-y-2.5 py-2", className)}>
      <span className="sr-only">{label}</span>
      <UiSkeleton className="h-4 w-3/4" />
      <UiSkeleton className="h-4 w-1/2" />
      <UiSkeleton className="h-14 w-full" />
    </div>
  )
}
