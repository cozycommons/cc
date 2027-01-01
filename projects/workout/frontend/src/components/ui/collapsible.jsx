import React from 'react';
import * as Primitive from '@ui-sdk/react/collapsible';
import { buttonVariants } from './button.jsx';
import { cn } from './utils.js';

export const Collapsible = Primitive.Collapsible;
export const CollapsibleContent = Primitive.CollapsiblePanel;

export function CollapsibleTrigger({ className, ...props }) {
  return <Primitive.CollapsibleTrigger {...props} className={cn(buttonVariants({ variant: 'ghost' }), className)} />;
}
