import * as React from "react"
import {
  Switch as SdkSwitch,
  SwitchThumb as SdkSwitchThumb,
} from "@ui-sdk/react/switch"

import { cn } from "@/lib/utils"

function Switch({ className, ...props }) {
  return (
    <SdkSwitch
      data-slot="switch"
      className={cn(
        "inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border border-input bg-muted p-0.5 transition-colors outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50 data-checked:border-primary data-checked:bg-primary",
        className
      )}
      {...props}
    >
      <SdkSwitchThumb className="block size-4.5 rounded-full bg-card shadow-xs transition-transform data-checked:translate-x-5" />
    </SdkSwitch>
  )
}

export { Switch }
