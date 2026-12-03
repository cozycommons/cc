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
        "data-pressed:bg-accent data-pressed:text-accent-foreground",
        className
      )}
      {...props}
    />
  )
}

export { Toggle }
