import React from 'react';
import { Toggle as TogglePrimitive } from '@ui-sdk/react/toggle';
import { cn } from './utils.js';

export function Toggle({ className, ...props }) {
  return (
    <TogglePrimitive
      {...props}
      className={cn(
        'inline-flex min-h-11 min-w-11 touch-manipulation cursor-pointer items-center justify-center gap-2 rounded-full border border-input bg-card px-3 text-sm font-semibold text-foreground',
        'transition-colors duration-(--duration-fast) ease-(--ease-standard) motion-reduce:transition-none',
        'data-pressed:border-primary data-pressed:bg-primary data-pressed:text-primary-foreground',
        '[@media(hover:hover)]:not-data-pressed:hover:bg-secondary [@media(hover:hover)]:data-pressed:hover:bg-[var(--surface-strong-hover)]',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-disabled:cursor-not-allowed data-disabled:opacity-50',
        className,
      )}
    />
  );
}
