import React from 'react';
import * as Primitive from '@ui-sdk/react/menu';
import { buttonVariants } from './button.jsx';
import { cn } from './utils.js';

export const Menu = Primitive.Menu;

export function MenuTrigger({ className, variant = 'secondary', size, ...props }) {
  return <Primitive.MenuTrigger {...props} className={cn(buttonVariants({ variant, size }), className)} />;
}

export function MenuContent({ className, ...props }) {
  return (
    <Primitive.MenuContent
      sideOffset={6}
      {...props}
      className={cn(
        'max-h-[var(--available-height,calc(100dvh-1.5rem))] min-w-40 max-w-[calc(100vw-1.5rem)] overflow-y-auto overscroll-contain rounded-[var(--radius-lg)] border border-border bg-popover p-1 text-popover-foreground shadow-(--shadow-overlay) outline-none',
        'data-[presentation=sheet]:inset-x-0 data-[presentation=sheet]:max-w-none data-[presentation=sheet]:rounded-b-none data-[presentation=sheet]:pb-[max(0.25rem,env(safe-area-inset-bottom))] [--sheet-backdrop:var(--backdrop)]',
        className,
      )}
    />
  );
}

export function MenuItem({ className, ...props }) {
  return (
    <Primitive.MenuItem
      {...props}
      className={cn(
        'flex min-h-11 cursor-pointer items-center gap-2 rounded-[var(--radius-md)] px-3 text-sm font-semibold outline-none',
        'data-highlighted:bg-secondary data-highlighted:ring-2 data-highlighted:ring-ring data-highlighted:ring-inset data-disabled:cursor-not-allowed data-disabled:opacity-50 data-destructive:text-[color:var(--danger-text)]',
        className,
      )}
    />
  );
}

export function MenuSeparator({ className, ...props }) {
  return <Primitive.MenuSeparator {...props} className={cn('my-1 border-t border-border', className)} />;
}
