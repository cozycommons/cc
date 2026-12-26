import * as React from "react"
import {
  Slider as SdkSlider,
  SliderControl as SdkSliderControl,
  SliderIndicator as SdkSliderIndicator,
  SliderThumb as SdkSliderThumb,
  SliderTrack as SdkSliderTrack,
  SliderValue as SdkSliderValue,
} from "@ui-sdk/react/slider"

import { cn } from "@/lib/utils"

function Slider({ className, ...props }) {
  return (
    <SdkSlider
      data-slot="slider"
      className={cn("w-full", className)}
      {...props}
    />
  )
}

function SliderValue({ className, ...props }) {
  return (
    <SdkSliderValue
      data-slot="slider-value"
      className={cn("text-sm tabular-nums text-muted-foreground", className)}
      {...props}
    />
  )
}

function SliderControl({ className, ...props }) {
  return (
    <SdkSliderControl
      data-slot="slider-control"
      className={cn("flex h-7 w-full cursor-pointer items-center touch-none data-disabled:cursor-not-allowed data-disabled:opacity-50", className)}
      {...props}
    />
  )
}

function SliderTrack({ className, ...props }) {
  return (
    <SdkSliderTrack
      data-slot="slider-track"
      className={cn("relative h-1.5 w-full rounded-full bg-muted", className)}
      {...props}
    />
  )
}

function SliderIndicator({ className, ...props }) {
  return (
    <SdkSliderIndicator
      data-slot="slider-indicator"
      className={cn("absolute inset-y-0 rounded-full bg-primary", className)}
      {...props}
    />
  )
}

function SliderThumb({ className, ...props }) {
  return (
    <SdkSliderThumb
      data-slot="slider-thumb"
      className={cn(
        "absolute top-1/2 size-4.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-primary bg-card shadow-xs transition-transform data-dragging:scale-110 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-[3px] motion-reduce:transition-none",
        className
      )}
      {...props}
    />
  )
}

export {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
  SliderValue,
}
