import React from 'react';
import { ChevronDown } from 'lucide-react';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/ui/collapsible';

export default function Disclosure({ label, children, className, onOpenChange, panelRef, hiddenUntilFound }) {
  return <Collapsible className={className} onOpenChange={onOpenChange}>
    <CollapsibleTrigger className="min-h-11">
      {label}<ChevronDown className="cs-disclosure-icon size-4 shrink-0" aria-hidden="true" />
    </CollapsibleTrigger>
    <CollapsiblePanel ref={panelRef} className="px-0 pt-2" keepMounted hiddenUntilFound={hiddenUntilFound}>
      {children}
    </CollapsiblePanel>
  </Collapsible>;
}
