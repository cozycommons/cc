import * as React from "react"
import {
  Select as SdkSelect,
  SelectContent as SdkSelectContent,
  SelectItem as SdkSelectItem,
  SelectTrigger as SdkSelectTrigger,
  SelectValue as SdkSelectValue,
} from "@ui-sdk/react/select"
import { ChevronDown } from "lucide-react"

import { cn } from "@/lib/utils"

function Select(props) {
  return <SdkSelect {...props} />
}

function SelectTrigger({ className, children, ...props }) {
  return (
    <SdkSelectTrigger
      data-slot="select-trigger"
      className={cn(
        "flex h-9 w-full items-center justify-between gap-2 rounded-lg border border-input bg-card px-3 py-1.5 text-sm [@media(pointer:coarse)]:text-base [@media(pointer:coarse)]:min-h-11 text-foreground outline-none transition-[color,box-shadow] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background aria-invalid:border-destructive disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    >
      {children}
      <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </SdkSelectTrigger>
  )
}

function SelectValue(props) {
  return <SdkSelectValue data-slot="select-value" {...props} />
}

function SelectContent({ className, ...props }) {
  return (
    <SdkSelectContent
      data-slot="select-content"
      className={cn(
        "z-50 max-h-[var(--available-height)] w-[var(--anchor-width)] min-w-32 overflow-auto rounded-[10px] border border-border bg-popover p-1 text-popover-foreground shadow-[var(--shadow-overlay)]",
        className
      )}
      {...props}
    />
  )
}

function SelectItem({ className, ...props }) {
  return (
    <SdkSelectItem
      data-slot="select-item"
      className={cn(
        "flex min-h-9 [@media(pointer:coarse)]:min-h-11 cursor-pointer items-center justify-between rounded-md px-2.5 py-1.5 text-sm outline-none select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-selected:text-[var(--link)]",
        className
      )}
      {...props}
    />
  )
}

export { Select, SelectContent, SelectItem, SelectTrigger, SelectValue }
