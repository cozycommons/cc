import React from 'react';
import * as Primitive from '@ui-sdk/react/segmented-control';
import { cn } from './utils.js';

export function SegmentedControl({ className, ...props }) {
  return (
    <Primitive.SegmentedControl
      {...props}
      className={cn('inline-flex max-w-full gap-1 rounded-full border border-input bg-muted p-1 data-vertical:flex-col data-vertical:rounded-[var(--radius-lg)]', className)}
    />
  );
}

export function SegmentedControlItem({ className, ...props }) {
  return (
    <Primitive.SegmentedControlItem
      {...props}
      className={cn(
        'inline-flex min-h-11 min-w-0 flex-1 touch-manipulation cursor-pointer items-center justify-center gap-2 rounded-full px-3 text-sm font-semibold text-muted-foreground',
        'transition-colors duration-(--duration-fast) ease-(--ease-standard) motion-reduce:transition-none',
        'data-checked:bg-primary data-checked:text-primary-foreground [@media(hover:hover)]:not-data-checked:hover:text-foreground',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-disabled:cursor-not-allowed data-disabled:opacity-50',
        className,
      )}
    />
  );
}
