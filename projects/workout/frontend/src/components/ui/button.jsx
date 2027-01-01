import React from 'react';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { cn } from './utils.js';

const variants = {
  primary: 'border-transparent bg-primary text-primary-foreground [@media(hover:hover)]:hover:bg-[var(--surface-strong-hover)]',
  accent: 'border-transparent bg-[var(--accent-moss-deep)] text-primary-foreground [@media(hover:hover)]:hover:bg-[color-mix(in_srgb,var(--accent-moss-deep)_85%,var(--surface-strong))]',
  secondary: 'border-input bg-card text-card-foreground [@media(hover:hover)]:hover:bg-secondary',
  ghost: 'border-transparent text-foreground [@media(hover:hover)]:hover:bg-secondary',
  danger: 'border-[color:var(--danger-text)] bg-[var(--status-danger-bg)] text-[color:var(--danger-text)] [@media(hover:hover)]:hover:bg-[color-mix(in_srgb,var(--accent-berry)_16%,var(--surface-card))]',
  'danger-solid': 'border-transparent bg-destructive text-destructive-foreground [@media(hover:hover)]:hover:bg-[var(--danger-hover)]',
};

const sizes = {
  sm: 'min-h-9 px-3 text-[13px] [@media(pointer:coarse)]:min-h-11',
  md: 'min-h-11 px-4 text-[14px]',
  lg: 'min-h-12 px-5 text-[15px]',
  icon: 'h-11 w-11 p-0',
  'icon-sm': 'h-9 w-9 p-0 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11',
};

export function buttonVariants({ variant = 'primary', size = 'md' } = {}) {
  return cn(
    'inline-flex shrink-0 touch-manipulation cursor-pointer items-center justify-center gap-2 rounded-[var(--radius-md)] border font-semibold',
    'transition-[background-color,border-color,color,scale] duration-(--duration-fast) ease-(--ease-standard) not-disabled:not-aria-disabled:active:scale-[0.98] motion-reduce:transition-none motion-reduce:not-disabled:not-aria-disabled:active:scale-100',
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50 data-disabled:cursor-not-allowed data-disabled:opacity-50 data-pending:cursor-wait',
    '[&_svg]:pointer-events-none [&_svg]:shrink-0',
    variants[variant],
    sizes[size],
  );
}

export function Button({ className, variant, size, ...props }) {
  return <ButtonPrimitive {...props} className={cn(buttonVariants({ variant, size }), className)} />;
}

export function IconButton({ variant = 'ghost', size = 'icon', ...props }) {
  return <Button {...props} variant={variant} size={size} />;
}
