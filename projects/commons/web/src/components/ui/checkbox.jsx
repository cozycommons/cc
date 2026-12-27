import * as React from "react"
import {
  Checkbox as SdkCheckbox,
  CheckboxIndicator as SdkCheckboxIndicator,
} from "@ui-sdk/react/checkbox"
import { Check } from "lucide-react"

import { cn } from "@/lib/utils"

function Checkbox({ className, ...props }) {
  return (
    <SdkCheckbox
      data-slot="checkbox"
      className={cn(
        "relative grid size-[18px] shrink-0 [@media(pointer:coarse)]:my-[13px] after:absolute after:top-1/2 after:left-1/2 after:-translate-1/2 [@media(pointer:coarse)]:after:size-11 place-items-center rounded-[5px] border border-input bg-card text-primary-foreground outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 data-checked:border-primary data-checked:bg-primary",
        className
      )}
      {...props}
    >
      <SdkCheckboxIndicator>
        <Check className="size-3.5" aria-hidden="true" />
      </SdkCheckboxIndicator>
    </SdkCheckbox>
  )
}

export { Checkbox }
