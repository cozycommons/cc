import * as React from "react"
import {
  Tabs as SdkTabs,
  TabsList as SdkTabsList,
  TabsPanel as SdkTabsPanel,
  TabsTab as SdkTabsTab,
} from "@ui-sdk/react/tabs"

import { cn } from "@/lib/utils"

function Tabs({ className, ...props }) {
  return <SdkTabs data-slot="tabs" className={cn("min-w-0", className)} {...props} />
}

function TabsList({ className, ...props }) {
  return (
    <SdkTabsList
      data-slot="tabs-list"
      className={cn(
        "inline-flex flex-wrap items-center gap-1 rounded-xl border border-border bg-muted/70 p-1",
        className
      )}
      {...props}
    />
  )
}

function TabsTab({ className, ...props }) {
  return (
    <SdkTabsTab
      data-slot="tabs-trigger"
      className={cn(
        "inline-flex min-h-10 cursor-pointer items-center justify-center rounded-lg px-3.5 text-sm font-semibold text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-ring/50 focus-visible:ring-[3px] data-selected:bg-card data-selected:text-foreground data-selected:shadow-xs",
        className
      )}
      {...props}
    />
  )
}

function TabsPanel({ className, ...props }) {
  return (
    <SdkTabsPanel
      data-slot="tabs-panel"
      className={cn("mt-4 min-w-0 outline-none", className)}
      {...props}
    />
  )
}

export { Tabs, TabsList, TabsPanel, TabsTab }
