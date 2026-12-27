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
        "inline-flex h-auto min-h-9 [@media(pointer:coarse)]:min-h-[50px] min-w-0 items-stretch rounded-lg bg-muted p-[3px]",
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
        "inline-flex min-w-9 [@media(pointer:coarse)]:min-w-11 [@media(pointer:coarse)]:min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-[6px] border border-transparent px-3 text-sm font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-checked:bg-card data-checked:text-foreground data-checked:border-input",
        className
      )}
      {...props}
    />
  )
}

export { SegmentedControl, SegmentedControlItem }
