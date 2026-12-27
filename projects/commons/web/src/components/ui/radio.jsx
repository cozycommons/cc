import * as React from "react"
import {
  Radio as SdkRadio,
  RadioGroup as SdkRadioGroup,
  RadioIndicator as SdkRadioIndicator,
} from "@ui-sdk/react/radio"

import { cn } from "@/lib/utils"

function RadioGroup({ className, ...props }) {
  return (
    <SdkRadioGroup
      data-slot="radio-group"
      className={cn("flex flex-wrap gap-3", className)}
      {...props}
    />
  )
}

function Radio({ className, children, ...props }) {
  return (
    <SdkRadio
      data-slot="radio"
      className={cn(
        "inline-flex min-h-9 [@media(pointer:coarse)]:min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 text-sm font-medium text-foreground outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-checked:border-primary data-checked:bg-accent data-checked:text-accent-foreground",
        className
      )}
      {...props}
    >
      <span className="grid size-[18px] shrink-0 place-items-center rounded-full border border-input bg-card">
        <SdkRadioIndicator className="size-2 rounded-full bg-[var(--link)]" />
      </span>
      {children}
    </SdkRadio>
  )
}

export { Radio, RadioGroup }
