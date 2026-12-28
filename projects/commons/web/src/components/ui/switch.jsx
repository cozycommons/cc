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
        "relative inline-flex h-5 w-9 shrink-0 [@media(pointer:coarse)]:my-3 after:absolute after:top-1/2 after:left-1/2 after:-translate-1/2 [@media(pointer:coarse)]:after:size-11 cursor-pointer items-center rounded-full bg-input p-0.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 data-checked:bg-primary",
        className
      )}
      {...props}
    >
      <SdkSwitchThumb className="block size-4 rounded-full bg-card transition-transform data-checked:translate-x-4 rtl:data-checked:-translate-x-4" />
    </SdkSwitch>
  )
}

export { Switch }
