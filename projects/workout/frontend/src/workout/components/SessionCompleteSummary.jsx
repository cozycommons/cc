import React from 'react';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { StatusMessage } from '../../components/ui/status-message';

export function SessionCompleteSummary({ summary, syncStatus, retryingSync = false, onRetrySync, onDone }) {
  const rows = summary ? [
    { label: 'Duration', value: summary.durationLabel },
    { label: 'Sets completed', value: summary.totalSets },
    { label: 'Total tonnage', value: `${summary.tonnage?.toLocaleString() ?? 0} lb` },
  ] : [];

  const failed = syncStatus === 'failed';
  const saving = syncStatus === 'saving';
  return (
    <section aria-labelledby="workout-summary-heading" className="space-y-4 py-3">
      <header className="space-y-1">
        <h1 id="workout-summary-heading" className="jk-display text-[44px] leading-none">Done.</h1>
        {summary?.title && <p className="text-lg font-semibold text-muted-foreground">{summary.title}</p>}
      </header>

      <dl className="grid gap-2 min-[420px]:grid-cols-3">
        {rows.map(({ label, value }) => (
          <Card key={label} className="gap-1! p-3!">
            <dt className="text-sm text-muted-foreground">{label}</dt>
            <dd className="jk-mono text-lg font-medium tabular-nums">{value}</dd>
          </Card>
        ))}
      </dl>

      {(syncStatus === 'local-only' || failed) && (
        <StatusMessage tone={failed ? 'danger' : 'warning'} live>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{failed ? 'Could not save your workout. Your progress is still available. Retry to finish saving.'
              : 'Saved on this device, but cloud save failed.'}</span>
            {onRetrySync && (
              <Button variant="secondary" size="sm" disabled={retryingSync} onClick={onRetrySync}>
                {retryingSync ? 'Retrying…' : 'Retry save'}
              </Button>
            )}
          </div>
        </StatusMessage>
      )}
      {saving && <StatusMessage live>Saving workout…</StatusMessage>}
      <Button disabled={failed || saving} onClick={onDone} variant="primary" size="lg" className="w-full">Done</Button>
    </section>
  );
}
