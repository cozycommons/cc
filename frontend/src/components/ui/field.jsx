import * as React from "react"
import {
  Field as SdkField,
  FieldDescription as SdkFieldDescription,
  FieldError as SdkFieldError,
  FieldLabel as SdkFieldLabel,
} from "@ui-sdk/react/field"

import { cn } from "@/lib/utils"

function Field({ className, ...props }) {
  return (
    <SdkField
      data-slot="field"
      className={cn("grid min-w-0 gap-2", className)}
      {...props}
    />
  )
}

function FieldLabel({ className, ...props }) {
  return (
    <SdkFieldLabel
      data-slot="field-label"
      className={cn("text-sm font-semibold text-foreground", className)}
      {...props}
    />
  )
}

function FieldDescription({ className, ...props }) {
  return (
    <SdkFieldDescription
      data-slot="field-description"
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

function FieldError({ className, ...props }) {
  return (
    <SdkFieldError
      data-slot="field-error"
      className={cn("text-sm font-medium text-destructive", className)}
      {...props}
    />
  )
}

export { Field, FieldDescription, FieldError, FieldLabel }
