import React from 'react';
import * as Primitive from '@ui-sdk/react/dialog';
import { buttonVariants } from './button.jsx';
import { cn } from './utils.js';

export const Dialog = Primitive.Dialog;

export const dialogBackdropClass = 'fixed inset-0 bg-[var(--backdrop)]';
// Use flex-col instead of grid: WebKit stretches fixed grid + h-fit popovers with top/bottom insets to max-height.
export const dialogPanelClass =
  'fixed flex flex-col h-fit max-h-[calc(var(--visual-viewport-height,100dvh)-1.5rem-env(safe-area-inset-bottom))] w-[calc(100%-1.5rem)] gap-3 overflow-y-auto overscroll-contain rounded-[var(--radius-card)] border border-border bg-popover p-4 text-popover-foreground shadow-(--shadow-overlay) outline-none';
export const dialogCenterClass =
  'inset-x-0 top-[var(--visual-viewport-top,0px)] bottom-[var(--keyboard-inset,0px)] m-auto';

export function DialogTrigger({ className, variant = 'primary', size, ...props }) {
  return <Primitive.DialogTrigger {...props} className={cn(buttonVariants({ variant, size }), className)} />;
}

export function DialogBackdrop({ className, ...props }) {
  return <Primitive.DialogBackdrop {...props} className={cn(dialogBackdropClass, className)} />;
}

export function DialogContent({ className, ...props }) {
  return (
    <Primitive.DialogContent
      initialFocus="content"
      {...props}
      className={cn(
        dialogPanelClass,
        'max-w-lg data-[presentation=dialog]:inset-x-0 data-[presentation=dialog]:top-[var(--visual-viewport-top,0px)] data-[presentation=dialog]:bottom-[var(--keyboard-inset,0px)] data-[presentation=dialog]:m-auto',
        'data-[presentation=sheet]:inset-x-0 data-[presentation=sheet]:w-full data-[presentation=sheet]:max-w-none data-[presentation=sheet]:rounded-b-none data-[presentation=sheet]:pb-[max(1rem,env(safe-area-inset-bottom))]',
        className,
      )}
    />
  );
}

export function DialogTitle({ className, ...props }) {
  return <Primitive.DialogTitle {...props} className={cn('jk-display text-2xl leading-tight', className)} />;
}

export function DialogDescription({ className, ...props }) {
  return <Primitive.DialogDescription {...props} className={cn('text-sm text-muted-foreground', className)} />;
}

export function DialogClose({ className, variant = 'secondary', size, ...props }) {
  return <Primitive.DialogClose {...props} className={cn(buttonVariants({ variant, size }), className)} />;
}
