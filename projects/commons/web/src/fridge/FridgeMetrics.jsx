import React, { useCallback, useEffect, useState } from 'react';
import { commonsRequest } from '../components/commonsIdentity.js';
import { formatBytes, problem } from './fridgeContent.js';

const ENDPOINTS = {
  fridge_content: 'Content stream (/fridge/c)',
  fridge_warm: 'Warm queue (/fridge/warm)',
  arcade_map: 'Arcade map (/arcade/w)',
};

const usd = (value) => `$${Number(value || 0).toFixed(2)}`;
const pct = (ratio) => (ratio === null || ratio === undefined ? '—' : `${Math.round(ratio * 100)}%`);
const latency = (ms) => (ms === null || ms === undefined ? '—' : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`);

export default function FridgeMetrics() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(async (windowDays) => {
    setError('');
    try {
      setData(await commonsRequest(`/fridge/metrics?days=${windowDays}`));
    } catch (err) {
      setError(problem(err));
    }
  }, []);

  useEffect(() => { load(days); }, [days, load]);

  const totals = data?.totals;
  const storage = data?.storage;
  const savings = data?.savings;
  const byEndpoint = data?.by_endpoint || [];

  return <section className="cc-account-section" aria-labelledby="fridge-metrics-heading">
    <div className="cc-account-connection">
      <div>
        <h2 id="fridge-metrics-heading">Cold-tier usage &amp; estimated savings</h2>
        <p className="cc-account-muted">Tracks which apps and endpoints hit your VPS hot cache versus thawing from Google Drive.</p>
      </div>
      <div className="cc-account-confirm" role="group" aria-label="Metrics window">
        {[7, 30, 90].map((option) => (
          <button
            key={option}
            type="button"
            className={`cc-button ${days === option ? 'cc-button--primary' : 'cc-button--ghost'}`}
            aria-pressed={days === option}
            onClick={() => setDays(option)}
          >
            {option}d
          </button>
        ))}
      </div>
    </div>
    {error && <p role="alert" className="cc-notice cc-notice--error">{error} <button type="button" className="cc-button cc-button--ghost" onClick={() => load(days)}>Retry</button></p>}
    {data === null ? !error && <p role="status" className="cc-account-muted">Loading usage metrics…</p> : <>
      <p className="cc-account-muted">
        <strong>{formatBytes(storage.cold_offloaded_bytes)}</strong> kept off VPS disk ·{' '}
        Est. <strong>{usd(savings.monthly_storage_saved_usd.vps_block)}/mo</strong> vs. VPS block ({usd(savings.monthly_storage_saved_usd.s3_standard)}/mo vs. S3 · {usd(savings.monthly_storage_saved_usd.r2)}/mo vs. R2) ·{' '}
        <strong>{usd(savings.window_egress_saved_usd.s3_standard)}</strong> S3 egress avoided ({days}d)
      </p>
      <p className="cc-account-muted">
        {totals.hot_hits} hot hits · {totals.cold_thaws} cold thaws · {pct(totals.hit_ratio)} hit rate ·{' '}
        {formatBytes(totals.bytes_served)} served · {formatBytes(totals.bytes_thawed)} thawed ·{' '}
        {formatBytes(totals.drive_bytes_avoided)} Drive reads avoided · avg thaw {latency(totals.avg_thaw_ms)}
      </p>
      {byEndpoint.length === 0 ? (
        <p className="cc-account-muted">No endpoint reads or thaws recorded in the last {days} days yet.</p>
      ) : (
        <table className="cc-fridge-table">
          <caption className="cc-account-muted">Endpoint activity (last {days} days)</caption>
          <thead>
            <tr>
              <th scope="col">App</th>
              <th scope="col">Endpoint</th>
              <th scope="col">Library</th>
              <th scope="col">Hot hits</th>
              <th scope="col">Cold thaws</th>
              <th scope="col">Served</th>
              <th scope="col">Thawed</th>
            </tr>
          </thead>
          <tbody>
            {byEndpoint.map((row) => (
              <tr key={`${row.app}:${row.endpoint}:${row.library_label}`}>
                <td>{row.app}</td>
                <td>{ENDPOINTS[row.endpoint] || row.endpoint}</td>
                <td className="cc-fridge-path">{row.library_label}</td>
                <td>{row.hot_hits}</td>
                <td>{row.cold_thaws}</td>
                <td>{formatBytes(row.bytes_served)}</td>
                <td>{formatBytes(row.bytes_thawed)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>}
  </section>;
}
