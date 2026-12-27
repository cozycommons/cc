import * as React from "react"
import {
  AlertDialog as SdkAlertDialog,
  AlertDialogBackdrop as SdkAlertDialogBackdrop,
  AlertDialogClose as SdkAlertDialogClose,
  AlertDialogContent as SdkAlertDialogContent,
  AlertDialogDescription as SdkAlertDialogDescription,
  AlertDialogTitle as SdkAlertDialogTitle,
  AlertDialogTrigger as SdkAlertDialogTrigger,
} from "@ui-sdk/react/alert-dialog"

import { buttonVariants } from "@/components/ui/button"
import { cn } from "@/lib/utils"

function AlertDialog(props) {
  return <SdkAlertDialog {...props} />
}

function AlertDialogTrigger({ className, variant = "outline", size = "default", ...props }) {
  return (
    <SdkAlertDialogTrigger
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  )
}

function AlertDialogBackdrop({ className, ...props }) {
  return (
    <SdkAlertDialogBackdrop
      data-slot="dialog-backdrop"
      className={cn("fixed inset-0 z-50 bg-[rgb(11_13_18_/_50%)]", className)}
      {...props}
    />
  )
}

function AlertDialogContent({ className, ...props }) {
  return (
    <SdkAlertDialogContent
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

function AlertDialogTitle({ className, ...props }) {
  return (
    <SdkAlertDialogTitle
      data-slot="dialog-title"
      className={cn("text-xl font-semibold leading-tight", className)}
      {...props}
    />
  )
}

function AlertDialogDescription({ className, ...props }) {
  return (
    <SdkAlertDialogDescription
      data-slot="dialog-description"
      className={cn("text-sm leading-relaxed text-muted-foreground", className)}
      {...props}
    />
  )
}

function AlertDialogClose({ className, variant = "outline", size = "default", ...props }) {
  return (
    <SdkAlertDialogClose
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  )
}

export {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
}
