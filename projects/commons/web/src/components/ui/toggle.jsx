import * as React from "react"
import { Toggle as SdkToggle } from "@ui-sdk/react/toggle"

import { buttonVariants } from "@/components/ui/button"
import { cn } from "@/lib/utils"

function Toggle({ className, variant = "ghost", size = "default", ...props }) {
  return (
    <SdkToggle
      data-slot="toggle"
      className={cn(
        buttonVariants({ variant, size }),
        "data-pressed:bg-[var(--link-soft)] data-pressed:text-[var(--on-link-soft)]",
        className
      )}
      {...props}
    />
  )
}

export { Toggle }
