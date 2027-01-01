import React from 'react';
import { Switch as SwitchPrimitive, SwitchThumb } from '@ui-sdk/react/switch';
import { cn } from './utils.js';

export function Switch({ className, ...props }) {
  return (
    <SwitchPrimitive
      {...props}
      className={cn(
        'relative inline-flex h-11 w-11 shrink-0 touch-manipulation cursor-pointer items-center rounded-[var(--radius-md)]',
        'before:absolute before:inset-x-0 before:top-1/2 before:h-6 before:-translate-y-1/2 before:rounded-full before:border before:border-input before:bg-card before:transition-colors before:duration-(--duration-fast) motion-reduce:before:transition-none',
        'data-checked:before:border-primary data-checked:before:bg-primary data-disabled:cursor-not-allowed data-disabled:opacity-50',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        className,
      )}
    >
      <SwitchThumb
        className="pointer-events-none relative ms-1 size-4 rounded-full bg-[var(--control-border)] transition-transform duration-(--duration-fast) ease-(--ease-standard) data-checked:translate-x-5 data-checked:bg-primary-foreground rtl:data-checked:-translate-x-5 motion-reduce:transition-none"
      />
    </SwitchPrimitive>
  );
}
