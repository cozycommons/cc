import React from 'react';
import * as Primitive from '@ui-sdk/react/progress';
import { cn } from './utils.js';

export function Progress({ className, label, ...props }) {
  return (
    <Primitive.Progress {...props} className={cn('grid gap-2', className)}>
      {label && <Primitive.ProgressLabel className="text-sm font-semibold">{label}</Primitive.ProgressLabel>}
      <Primitive.ProgressTrack className="h-2 w-full overflow-hidden rounded-full bg-muted">
        <Primitive.ProgressIndicator className="h-full rounded-full bg-primary transition-[width,transform] duration-(--duration-base) ease-(--ease-standard) data-indeterminate:mx-auto data-indeterminate:w-1/3 motion-safe:data-indeterminate:animate-pulse motion-reduce:transition-none" />
      </Primitive.ProgressTrack>
    </Primitive.Progress>
  );
}
