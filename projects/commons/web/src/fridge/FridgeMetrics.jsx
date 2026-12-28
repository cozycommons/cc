import React, { useCallback, useEffect, useRef, useState } from 'react';
import { commonsRequest } from '../components/commonsIdentity.js';
import { formatBytes, libraryTitle, problem } from './fridgeContent.js';

const WINDOWS = [7, 30, 90];
const ENDPOINTS = {
  fridge_content: 'Content stream (/fridge/c)',
  fridge_warm: 'Warm queue (/fridge/warm)',
  arcade_map: 'Arcade map (/arcade/w)',
};
const APPS = {
  sprout: 'Sprout',
  arcade: 'Arcade',
  direct: 'Direct',
};
const BENCHMARK_FOOTNOTE = '$0.10/GiB·mo VPS block · $0.023 S3 · $0.015 R2 · $0.09 S3 egress';

const appName = (app) => (Object.hasOwn(APPS, app) ? APPS[app] : String(app || 'direct'));
const endpointName = (endpoint) => (Object.hasOwn(ENDPOINTS, endpoint) ? ENDPOINTS[endpoint] : String(endpoint || ''));
const usd = (value) => `$${Number(value || 0).toFixed(2)}`;
const pct = (ratio) => (ratio === null || ratio === undefined ? '—' : `${Math.round(ratio * 100)}%`);
const hitPercent = (ratio) => (ratio === null || ratio === undefined ? 0 : Math.max(0, Math.min(100, Math.round(ratio * 100))));
const latency = (ms) => (ms === null || ms === undefined ? '—' : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`);
const countLabel = (count, singular, plural) => `${count} ${count === 1 ? singular : plural}`;

export default function FridgeMetrics() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined');
  const sectionRef = useRef(null);
  const requestSeq = useRef(0);

  const load = useCallback(async (windowDays) => {
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    setError('');
    try {
      const result = await commonsRequest(`/fridge/metrics?days=${windowDays}`);
      if (requestSeq.current === seq) setData(result);
    } catch (err) {
      if (requestSeq.current === seq) setError(problem(err));
    }
  }, []);

  useEffect(() => {
    if (visible) return undefined;
    const node = sectionRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return undefined;
    }
    const rect = node.getBoundingClientRect?.();
    if (!rect || rect.top <= (window.innerHeight || 0) + 400) {
      setVisible(true);
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '400px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible) return undefined;
    load(days);
    return () => { requestSeq.current += 1; };
  }, [visible, days, load]);

  const totals = data?.totals || {};
  const storage = data?.storage || {};
  const savings = data?.savings || {};
  const monthlyStorage = savings.monthly_storage_saved_usd || {};
  const windowEgress = savings.window_egress_saved_usd || {};
  const byApp = Array.isArray(data?.by_app) ? data.by_app : [];
  const byEndpoint = Array.isArray(data?.by_endpoint) ? data.by_endpoint : [];
  const hotHits = Number(totals.hot_hits) || 0;
  const coldThaws = Number(totals.cold_thaws) || 0;
  const totalOps = hotHits + coldThaws;
  const hitWidth = totalOps > 0 ? hitPercent(totals.hit_ratio) : 0;
  const coldWidth = totalOps > 0 ? Math.max(0, 100 - hitWidth) : 0;
  const hitBarLabel = totalOps > 0
    ? `Cache hit rate ${pct(totals.hit_ratio)}: ${countLabel(hotHits, 'hot hit', 'hot hits')}, ${countLabel(coldThaws, 'cold thaw', 'cold thaws')}`
    : 'No cache reads recorded yet';

  return <section ref={sectionRef} className="cc-account-section cc-fridge-metrics" aria-labelledby="fridge-metrics-heading">
    <div className="cc-account-connection cc-fridge-metrics__head">
      <div>
        <h2 id="fridge-metrics-heading">Cold-tier usage &amp; estimated savings</h2>
        <p className="cc-account-muted">Tracks VPS hot-cache hits against Google Drive thaws.</p>
      </div>
      <div className="cc-account-confirm cc-fridge-window" role="group" aria-label="Metrics window">
        {WINDOWS.map((option) => (
          <button
            key={option}
            type="button"
            className={`cc-button cc-button--small ${days === option ? 'cc-button--primary' : 'cc-button--ghost'}`}
            aria-pressed={days === option}
            onClick={() => { setVisible(true); setDays(option); }}
          >
            {option}d
          </button>
        ))}
      </div>
    </div>
    {error && (
      <p role="alert" className="cc-notice cc-notice--error">
        {error}{' '}
        <button type="button" className="cc-button cc-button--small cc-button--ghost" onClick={() => load(days)}>
          Retry
        </button>
      </p>
    )}
    {data === null ? !error && <p role="status" className="cc-account-muted">Loading usage metrics…</p> : <>
      <div className="cc-fridge-summary" role="region" aria-label="Storage and hit-rate summary">
        <article className="cc-fridge-stat">
          <span className="cc-fridge-stat__label">Offloaded cold storage</span>
          <strong className="cc-fridge-stat__value">{formatBytes(storage.cold_offloaded_bytes)}</strong>
          <p className="cc-fridge-stat__meta">
            Kept off VPS disk · {formatBytes(storage.hot_used_bytes)} hot on VPS
          </p>
        </article>
        <article className="cc-fridge-stat">
          <span className="cc-fridge-stat__label">Est. monthly savings</span>
          <strong className="cc-fridge-stat__value">{usd(monthlyStorage.vps_block)}/mo</strong>
          <p className="cc-fridge-stat__meta">vs. VPS block</p>
          <div className="cc-fridge-pills" aria-label="Cloud storage and egress comparisons">
            <span className="cc-fridge-pill">S3 {usd(monthlyStorage.s3_standard)}/mo</span>
            <span className="cc-fridge-pill">R2 {usd(monthlyStorage.r2)}/mo</span>
            <span className="cc-fridge-pill">S3 egress ({days}d) {usd(windowEgress.s3_standard)}</span>
          </div>
        </article>
        <article className="cc-fridge-stat">
          <span className="cc-fridge-stat__label">Cache hit rate</span>
          <strong className="cc-fridge-stat__value">{pct(totals.hit_ratio)}</strong>
          <div className="cc-fridge-hitbar" role="img" aria-label={hitBarLabel}>
            <span className="cc-fridge-hitbar__hot" style={{ width: `${hitWidth}%` }} />
            <span className="cc-fridge-hitbar__cold" style={{ width: `${coldWidth}%` }} />
          </div>
          <p className="cc-fridge-stat__meta">
            {countLabel(hotHits, 'hot hit', 'hot hits')} · {countLabel(coldThaws, 'cold thaw', 'cold thaws')} · avg thaw {latency(totals.avg_thaw_ms)}
          </p>
        </article>
        <article className="cc-fridge-stat">
          <span className="cc-fridge-stat__label">Drive reads avoided</span>
          <strong className="cc-fridge-stat__value">{formatBytes(totals.drive_bytes_avoided)}</strong>
          <p className="cc-fridge-stat__meta">
            {formatBytes(totals.bytes_served)} served · {formatBytes(totals.bytes_thawed)} thawed
          </p>
        </article>
      </div>
      {byApp.length > 0 && (
        <div className="cc-fridge-apps" role="region" aria-labelledby="fridge-metrics-apps-heading">
          <h3 id="fridge-metrics-apps-heading" className="cc-fridge-subheading">By app (last {days} days)</h3>
          <ul className="cc-fridge-app-grid">
            {byApp.map((row, index) => (
              <li key={`${row.app}:${index}`} className="cc-fridge-app-card">
                <div className="cc-fridge-app-card__head">
                  <strong className="cc-fridge-app-card__name">{appName(row.app)}</strong>
                  <span className="cc-fridge-pill">
                    {countLabel(Number(row.library_count) || 0, 'library', 'libraries')}
                  </span>
                </div>
                <dl className="cc-fridge-app-card__stats">
                  <div>
                    <dt>Published</dt>
                    <dd>{formatBytes(row.published_bytes)}</dd>
                  </div>
                  <div>
                    <dt>Hit rate</dt>
                    <dd>{pct(row.hit_ratio)}</dd>
                  </div>
                  <div>
                    <dt>Cold thaws</dt>
                    <dd>{Number(row.cold_thaws) || 0}</dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>
        </div>
      )}
      {byEndpoint.length === 0 ? (
        <p className="cc-account-muted cc-fridge-empty">No endpoint reads or thaws recorded in the last {days} days yet.</p>
      ) : (
        <div className="cc-fridge-table-wrap">
          <table className="cc-fridge-table">
            <caption className="cc-account-muted">Endpoint activity (last {days} days)</caption>
            <thead>
              <tr>
                <th scope="col">App</th>
                <th scope="col">Endpoint</th>
                <th scope="col">Library</th>
                <th scope="col" className="cc-fridge-num">Hot hits</th>
                <th scope="col" className="cc-fridge-num">Cold thaws</th>
                <th scope="col" className="cc-fridge-num">Served</th>
                <th scope="col" className="cc-fridge-num">Thawed</th>
              </tr>
            </thead>
            <tbody>
              {byEndpoint.map((row, index) => (
                <tr key={`${row.app}:${row.endpoint}:${row.library_label}:${index}`}>
                  <td className="cc-fridge-app-cell">{appName(row.app)}</td>
                  <td>{endpointName(row.endpoint)}</td>
                  <td className="cc-fridge-path">{libraryTitle(row.library_label)}</td>
                  <td className="cc-fridge-num">{Number(row.hot_hits) || 0}</td>
                  <td className="cc-fridge-num">{Number(row.cold_thaws) || 0}</td>
                  <td className="cc-fridge-num">{formatBytes(row.bytes_served)}</td>
                  <td className="cc-fridge-num">{formatBytes(row.bytes_thawed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="cc-fridge-footnote">Benchmarks: {BENCHMARK_FOOTNOTE}</p>
    </>}
  </section>;
}
