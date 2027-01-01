import * as React from "react"
import {
  createToaster,
  Toast as SdkToast,
  ToastAction as SdkToastAction,
  ToastClose as SdkToastClose,
  ToastDescription as SdkToastDescription,
  ToastRegion as SdkToastRegion,
  ToastTitle as SdkToastTitle,
} from "@ui-sdk/react/toast"
import { X } from "lucide-react"

import { buttonVariants } from "@/components/ui/button"
import { cn } from "@/lib/utils"

function ToastViewport({ toaster, className, ...props }) {
  return (
    <SdkToastRegion
      toaster={toaster}
      maxVisible={2}
      className={cn(
        "fixed z-50 grid w-[min(23rem,calc(100vw-2rem))] gap-2",
        className
      )}
      style={{
        right: "max(1rem, env(safe-area-inset-right))",
        bottom: "max(1rem, env(safe-area-inset-bottom))",
      }}
      {...props}
    >
      {(item) => (
        <SdkToast
          data-slot="card"
          className="flex items-center gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5 text-card-foreground shadow-[var(--shadow-overlay)]"
        >
          <div className="min-w-0 flex-1">
            <SdkToastTitle className="text-sm font-semibold" />
            {item.description && (
              <SdkToastDescription className="text-xs text-muted-foreground" />
            )}
          </div>
          {item.action && (
            <SdkToastAction
              className={buttonVariants({ variant: "outline", size: "sm" })}
            />
          )}
          <SdkToastClose
            aria-label="Dismiss notification"
            className={buttonVariants({ variant: "ghost", size: "icon" })}
          >
            <X className="size-4" aria-hidden="true" />
          </SdkToastClose>
        </SdkToast>
      )}
    </SdkToastRegion>
  )
}

export { createToaster, ToastViewport }
