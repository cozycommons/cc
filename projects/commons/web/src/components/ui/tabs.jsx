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
        "flex min-h-10 min-w-0 items-stretch gap-2 overflow-x-auto overflow-y-hidden shadow-[inset_0_-1px_0_var(--border)]",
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
        "inline-flex min-h-10 shrink-0 [@media(pointer:coarse)]:min-h-11 cursor-pointer items-center justify-center whitespace-nowrap px-2 text-sm font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:inset-ring-2 focus-visible:inset-ring-ring data-selected:shadow-[inset_0_-2px_0_var(--link)] data-selected:text-foreground",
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
      className={cn("mt-4 min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background", className)}
      {...props}
    />
  )
}

export { Tabs, TabsList, TabsPanel, TabsTab }
