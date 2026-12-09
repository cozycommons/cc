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
        "grid size-5 shrink-0 place-items-center rounded border border-input bg-card text-primary-foreground shadow-xs outline-none transition-colors focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50 data-checked:border-primary data-checked:bg-primary",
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
