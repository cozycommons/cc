import * as React from "react"
import { Textarea as SdkTextarea } from "@ui-sdk/react/textarea"

import { cn } from "@/lib/utils"

function Textarea({ className, ...props }) {
  return (
    <SdkTextarea
      data-slot="textarea"
      className={cn(
        "placeholder:text-muted-foreground selection:bg-primary selection:text-primary-foreground border-input flex h-9 min-h-[88px] w-full rounded-lg border bg-card px-3 py-2 text-sm [@media(pointer:coarse)]:text-base transition-[color,box-shadow] outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background aria-invalid:border-destructive disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
