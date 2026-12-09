import React, { useMemo } from 'react';
import { Button } from '../../components/jk/Button';

export function SessionCompleteSummary({ summary, onDone }) {
  const rows = useMemo(() => {
    if (!summary) return [];
    return [
      { label: 'Session', value: summary.title },
      { label: 'Time', value: summary.durationLabel },
      { label: 'Sets completed', value: String(summary.totalSets) },
      { label: 'Total tonnage', value: `${summary.tonnage} lb` },
    ];
  }, [summary]);

  return (
    <div className="h-[100dvh] bg-[var(--paper-50)] text-[var(--neutral-800)] flex flex-col overflow-hidden">
      <main className="flex-1 overflow-y-auto p-4 space-y-4">
        <header className="space-y-1">
          <h1 className="jk-display text-[44px] leading-none">Done.</h1>
          <p className="text-[22px] leading-tight text-[var(--neutral-600)]">{summary?.title}</p>
        </header>

        <section className="rounded-[14px] border border-[var(--neutral-200)] bg-[var(--paper-50)] p-3 space-y-2">
          {rows.map((row) => (
            <div key={row.label} className="flex items-baseline justify-between border-b border-[var(--neutral-200)] pb-2 last:border-0 last:pb-0">
              <span className="jk-mono-label text-[12px] text-[var(--neutral-500)]">{row.label}</span>
              <span className="text-[16px] font-medium text-right max-w-[60%]">{row.value}</span>
            </div>
          ))}
        </section>

        <Button onClick={onDone} size="lg" className="w-full">Done</Button>
      </main>
    </div>
  );
}
