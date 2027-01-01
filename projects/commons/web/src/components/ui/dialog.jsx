import * as React from "react"
import {
  Dialog as SdkDialog,
  DialogBackdrop as SdkDialogBackdrop,
  DialogClose as SdkDialogClose,
  DialogContent as SdkDialogContent,
  DialogDescription as SdkDialogDescription,
  DialogTitle as SdkDialogTitle,
  DialogTrigger as SdkDialogTrigger,
} from "@ui-sdk/react/dialog"

import { buttonVariants } from "@/components/ui/button"
import { cn } from "@/lib/utils"

function Dialog(props) {
  return <SdkDialog {...props} />
}

function DialogTrigger({ className, variant = "outline", size = "default", ...props }) {
  return (
    <SdkDialogTrigger
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  )
}

function DialogBackdrop({ className, ...props }) {
  return (
    <SdkDialogBackdrop
      data-slot="dialog-backdrop"
      className={cn("fixed inset-0 z-50 bg-[rgb(11_13_18_/_50%)]", className)}
      {...props}
    />
  )
}

function DialogContent({ className, ...props }) {
  return (
    <SdkDialogContent
      data-slot="dialog-content"
      // Use flex-col instead of grid: WebKit stretches fixed grid + h-fit popovers with inset-0 to max-height.
      className={cn(
        "fixed inset-0 z-50 m-auto flex flex-col h-fit max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md gap-4 overflow-auto rounded-[14px] border border-border bg-card p-6 text-card-foreground shadow-[var(--shadow-overlay)]",
        className
      )}
      {...props}
    />
  )
}

function DialogTitle({ className, ...props }) {
  return (
    <SdkDialogTitle
      data-slot="dialog-title"
      className={cn("text-xl font-semibold leading-tight", className)}
      {...props}
    />
  )
}

function DialogDescription({ className, ...props }) {
  return (
    <SdkDialogDescription
      data-slot="dialog-description"
      className={cn("text-sm leading-relaxed text-muted-foreground", className)}
      {...props}
    />
  )
}

function DialogClose({ className, variant = "outline", size = "default", ...props }) {
  return (
    <SdkDialogClose
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
}
