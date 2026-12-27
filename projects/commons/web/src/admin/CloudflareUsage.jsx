import React, { useEffect, useState } from 'react';
import { Button } from '@/components/ui';
import { adminRequest } from './api.js';
import { Loading, RequestError } from './AdminControls.jsx';

const OVERALL_LABEL = {
  green: 'Healthy',
  yellow: 'Watch',
  red: 'Near limit',
  unknown: 'Unavailable',
};

const ROW_LABEL = {
  green: 'OK',
  yellow: 'Watch',
  red: 'High',
  unknown: 'N/A',
};

function formatCompact(value) {
  if (value >= 1_000_000) {
    const scaled = value / 1_000_000;
    return `${scaled >= 10 || Number.isInteger(scaled) ? Math.round(scaled) : scaled.toFixed(1)}M`;
  }
  if (value >= 1_000) {
    const scaled = value / 1_000;
    return `${scaled >= 100 || Number.isInteger(scaled) ? Math.round(scaled) : scaled.toFixed(1)}k`;
  }
  return Math.round(value).toLocaleString();
}

function formatBytes(value) {
  if (value >= 1_000_000_000) {
    const gb = value / 1_000_000_000;
    return `${Number.isInteger(gb) ? gb : gb.toFixed(gb >= 10 ? 1 : 2)} GB`;
  }
  if (value >= 1_000_000) {
    const mb = value / 1_000_000;
    return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
  }
  if (value >= 1_000) {
    const kb = value / 1_000;
    return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  return `${Math.round(value)} B`;
}

function formatGbSeconds(value) {
  if (value >= 1_000) return `${formatCompact(value)} GB-s`;
  return `${Number.isInteger(value) ? value : value.toFixed(1)} GB-s`;
}

function formatMetricUsage(metric) {
  if (metric.used === null || metric.used === undefined) return 'Unavailable';
  if (metric.unit === 'bytes') return `${formatBytes(metric.used)} / ${formatBytes(metric.limit)}`;
  if (metric.unit === 'gb_s') return `${formatGbSeconds(metric.used)} / ${formatGbSeconds(metric.limit)}`;
  return `${formatCompact(metric.used)} / ${formatCompact(metric.limit)}`;
}

function formatPercent(metric) {
  if (metric.percent === null || metric.percent === undefined) return '';
  if (metric.used > 0 && metric.percent < 0.1) return '<0.1%';
  return `${metric.percent >= 10 || Number.isInteger(metric.percent) ? Math.round(metric.percent) : metric.percent.toFixed(1)}%`;
}

function StatusPill({ status, label }) {
  return <span className="admin-cf-pill" data-status={status}>
    <i aria-hidden="true" />
    {label}
  </span>;
}

export default function CloudflareUsage({ onAccessLost }) {
  const [state, setState] = useState({ busy: true });
  const [request, setRequest] = useState({ n: 0, refresh: false });

  useEffect(() => {
    const controller = new AbortController();
    setState((previous) => ({ data: previous.data, busy: true }));
    const path = request.refresh ? '/cloudflare-usage?refresh=true' : '/cloudflare-usage';
    adminRequest(path, { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setState({ data }); })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (err.status === 401 || err.status === 403) onAccessLost(err.status);
        else setState((previous) => ({ data: previous.data, error: err.message }));
      });
    return () => controller.abort();
  }, [request, onAccessLost]);

  const reload = (refresh = true) => setRequest((current) => ({ n: current.n + 1, refresh }));
  const data = state.data;

  return <section className="admin-panel admin-report admin-cf" aria-label="Cloudflare DO" aria-busy={Boolean(state.busy)}>
    <header className="admin-cf-header">
      <div>
        <h2>Cloudflare DO</h2>
        <p className="admin-muted admin-cf-sub">Free tier · today UTC</p>
      </div>
      <div className="admin-cf-actions">
        {data?.configured && <StatusPill status={data.status} label={OVERALL_LABEL[data.status] || 'Unknown'} />}
        <Button variant="ghost" disabled={Boolean(state.busy)} onClick={() => reload(true)}>
          {state.busy && data ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>
    </header>

    {state.error && <RequestError error={state.error} onRetry={() => reload(true)} />}

    {!data && state.busy ? <Loading label="Loading Cloudflare usage" />
      : data && !data.configured ? (
        <p className="admin-muted">
          Set <code>CLOUDFLARE_ACCOUNT_ID</code> and <code>CLOUDFLARE_ANALYTICS_API_TOKEN</code> on the Commons API to monitor free-tier limits.
        </p>
      ) : data ? (
        <ul className="admin-list">
          {data.metrics.map((metric) => {
            const width = metric.percent == null ? 0 : Math.min(100, Math.max(metric.used > 0 ? 1 : 0, metric.percent));
            const pct = formatPercent(metric);
            return <li key={metric.key} className="admin-cf-row" data-status={metric.status}>
              <div className="admin-cf-row-head">
                <strong>{metric.label}</strong>
                <div className="admin-cf-row-meta">
                  <span className="admin-muted admin-cf-values">
                    {formatMetricUsage(metric)}{pct ? ` · ${pct}` : ''}
                  </span>
                  <StatusPill status={metric.status} label={ROW_LABEL[metric.status] || 'N/A'} />
                </div>
              </div>
              <div className="admin-cf-track" aria-hidden="true">
                <i style={{ width: `${width}%` }} />
              </div>
            </li>;
          })}
        </ul>
      ) : null}
  </section>;
}
