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
        "inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-md border border-border bg-card px-3 py-1.5 text-sm font-medium text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] data-checked:border-primary data-checked:bg-accent data-checked:text-accent-foreground",
        className
      )}
      {...props}
    >
      <span className="grid size-4 shrink-0 place-items-center rounded-full border border-input bg-background">
        <SdkRadioIndicator className="size-2 rounded-full bg-primary" />
      </span>
      {children}
    </SdkRadio>
  )
}

export { Radio, RadioGroup }
