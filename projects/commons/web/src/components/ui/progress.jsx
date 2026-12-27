import * as React from "react"
import {
  Progress as SdkProgress,
  ProgressIndicator as SdkProgressIndicator,
  ProgressLabel as SdkProgressLabel,
  ProgressTrack as SdkProgressTrack,
  ProgressValue as SdkProgressValue,
} from "@ui-sdk/react/progress"

import { cn } from "@/lib/utils"

function Progress({ className, ...props }) {
  return <SdkProgress data-slot="progress" className={cn("w-full", className)} {...props} />
}

function ProgressLabel({ className, ...props }) {
  return <SdkProgressLabel data-slot="progress-label" className={cn("text-sm", className)} {...props} />
}

function ProgressValue({ className, ...props }) {
  return <SdkProgressValue data-slot="progress-value" className={cn("text-sm tabular-nums", className)} {...props} />
}

function ProgressTrack({ className, ...props }) {
  return (
    <SdkProgressTrack
      data-slot="progress-track"
      className={cn("relative h-1.5 w-full overflow-hidden rounded-full bg-[var(--commons-track)]", className)}
      {...props}
    />
  )
}

function ProgressIndicator({ className, ...props }) {
  return (
    <SdkProgressIndicator
      data-slot="progress-indicator"
      className={cn("h-full bg-[var(--link)] transition-[width] motion-reduce:transition-none", className)}
      {...props}
    />
  )
}

export { Progress, ProgressIndicator, ProgressLabel, ProgressTrack, ProgressValue }
