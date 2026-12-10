import React from 'react';
import * as Primitive from '@ui-sdk/react/alert-dialog';
import { buttonVariants } from './button.jsx';
import { dialogBackdropClass, dialogCenterClass, dialogPanelClass } from './dialog.jsx';
import { cn } from './utils.js';

export const AlertDialog = Primitive.AlertDialog;

export function AlertDialogBackdrop({ className, ...props }) {
  return <Primitive.AlertDialogBackdrop {...props} className={cn(dialogBackdropClass, className)} />;
}

export function AlertDialogContent({ className, ...props }) {
  return <Primitive.AlertDialogContent {...props} className={cn(dialogPanelClass, dialogCenterClass, 'max-w-md', className)} />;
}

export function AlertDialogTitle({ className, ...props }) {
  return <Primitive.AlertDialogTitle {...props} className={cn('jk-display text-2xl leading-tight', className)} />;
}

export function AlertDialogDescription({ className, ...props }) {
  return <Primitive.AlertDialogDescription {...props} className={cn('text-sm text-muted-foreground', className)} />;
}

export function AlertDialogClose({ className, variant = 'secondary', size, ...props }) {
  return <Primitive.AlertDialogClose {...props} className={cn(buttonVariants({ variant, size }), className)} />;
}
