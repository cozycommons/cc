import * as React from "react"
import {
  SegmentedControl as SdkSegmentedControl,
  SegmentedControlItem as SdkSegmentedControlItem,
} from "@ui-sdk/react/segmented-control"

import { cn } from "@/lib/utils"

function SegmentedControl({ className, ...props }) {
  return (
    <SdkSegmentedControl
      data-slot="segmented-control"
      className={cn(
        "inline-flex min-w-0 items-center gap-0.5 rounded-xl border border-border bg-muted p-0.5",
        className
      )}
      {...props}
    />
  )
}

function SegmentedControlItem({ className, ...props }) {
  return (
    <SdkSegmentedControlItem
      data-slot="segmented-control-item"
      className={cn(
        "inline-flex min-h-9 min-w-9 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3 text-sm font-semibold text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-ring/50 focus-visible:ring-[3px] data-checked:bg-card data-checked:text-foreground data-checked:shadow-xs",
        className
      )}
      {...props}
    />
  )
}

export { SegmentedControl, SegmentedControlItem }
