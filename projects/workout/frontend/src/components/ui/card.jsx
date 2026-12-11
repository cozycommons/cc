import React from 'react';
import { cn } from './utils.js';

export function Card({ className, ...props }) {
  return <div {...props} className={cn('grid gap-4 rounded-[var(--radius-lg)] border border-[color:var(--border-subtle)] bg-card p-4 text-card-foreground shadow-(--shadow-sm)', className)} />;
}

export function CardTitle({ className, ...props }) {
  return <h2 {...props} className={cn('jk-display text-xl leading-tight', className)} />;
}
