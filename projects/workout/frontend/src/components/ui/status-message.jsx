import React from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { cn } from './utils.js';

const tones = {
  neutral: { Icon: Info, styles: 'border-border bg-muted text-muted-foreground' },
  info: { Icon: Info, styles: 'border-[color:var(--status-info-border)] bg-[var(--status-info-bg)] text-[color:var(--info-text)]' },
  success: { Icon: CheckCircle2, styles: 'border-[color:var(--status-success-border)] bg-accent text-accent-foreground' },
  warning: { Icon: AlertTriangle, styles: 'border-[color:var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[color:var(--warning-text)]' },
  danger: { Icon: AlertCircle, styles: 'border-[color:var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[color:var(--danger-text)]' },
};

export function StatusMessage({ tone = 'neutral', live = false, icon = true, className, children, ...props }) {
  const { Icon, styles } = tones[tone];
  const role = tone === 'danger' ? 'alert' : live ? 'status' : undefined;

  return (
    <div {...props} role={role} className={cn('flex items-start gap-2 rounded-[var(--radius-md)] border p-3 text-sm', styles, className)}>
      {icon && <Icon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />}
      <div className="min-w-0">{children}</div>
    </div>
  );
}
