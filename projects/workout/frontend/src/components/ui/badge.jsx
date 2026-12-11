import React from 'react';
import { cn } from './utils.js';

const variants = {
  neutral: 'border-border bg-muted text-muted-foreground',
  accent: 'border-[color:var(--status-success-border)] bg-accent text-accent-foreground',
  info: 'border-[color:var(--status-info-border)] bg-[var(--status-info-bg)] text-[color:var(--info-text)]',
  warning: 'border-[color:var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[color:var(--warning-text)]',
  danger: 'border-[color:var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[color:var(--danger-text)]',
  strong: 'border-primary bg-primary text-primary-foreground',
};

export function Badge({ className, variant = 'neutral', ...props }) {
  return <span {...props} className={cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-semibold', variants[variant], className)} />;
}
