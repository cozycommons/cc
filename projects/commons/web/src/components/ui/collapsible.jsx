import * as React from "react"
import {
  Collapsible as SdkCollapsible,
  CollapsiblePanel as SdkCollapsiblePanel,
  CollapsibleTrigger as SdkCollapsibleTrigger,
} from "@ui-sdk/react/collapsible"

import { cn } from "@/lib/utils"

function Collapsible({ className, ...props }) {
  return (
    <SdkCollapsible
      data-slot="collapsible"
      className={cn("min-w-0", className)}
      {...props}
    />
  )
}

function CollapsibleTrigger({ className, ...props }) {
  return (
    <SdkCollapsibleTrigger
      data-slot="collapsible-trigger"
      className={cn(
        "flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        className
      )}
      {...props}
    />
  )
}

function CollapsiblePanel({ className, ...props }) {
  return (
    <SdkCollapsiblePanel
      data-slot="collapsible-panel"
      className={cn("px-3 pb-3 pt-1 text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Collapsible,
  CollapsiblePanel,
  CollapsiblePanel as CollapsibleContent,
  CollapsibleTrigger,
}
