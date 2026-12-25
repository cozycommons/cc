import React, { useState } from 'react';
import { commonsRequest } from '../components/commonsIdentity.js';
import { formatBytes, problem } from './fridgeContent.js';

const STATES = { queued: 'Queued', filling: 'Thawing', hot: 'Hot', cold: 'Cold' };
const INITIAL_VISIBLE = 8;
const share = (part, whole) => `${whole > 0 ? Math.min(100, (part / whole) * 100) : 0}%`;
const seen = (value) => (value ? new Date(value).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');

function CacheItem({ item, label, onChanged, onRemoved }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const act = async (action) => {
    setBusy(action); setError('');
    try {
      if (action === 'evict') {
        await commonsRequest(`/fridge/cache/${encodeURIComponent(item.item_id)}`, { method: 'DELETE' });
        onRemoved(item.item_id);
        return;
      }
      const answer = await commonsRequest(`/fridge/cache/${encodeURIComponent(item.item_id)}/${action}`, { method: 'POST', body: {} });
      onChanged({ ...item, pinned: answer?.pinned ?? action === 'pin' });
    } catch (err) { setError(problem(err)); }
    setBusy('');
  };
  return <li className="cc-account-connection">
    <div>
      <strong className="cc-fridge-path">{item.path}</strong>
      <span className="cc-account-muted"> · {label ?? 'Unpublished'} · {formatBytes(item.size)} · {STATES[item.state] || item.state}{item.pinned ? ' · Pinned' : ''}</span>
      <p className="cc-account-muted">{item.pinned ? 'Kept until you unpin it' : item.expires_at ? `Expires ${seen(item.expires_at)}` : ''}
        {item.last_access_at ? ` · Opened ${seen(item.last_access_at)}` : ''}</p>
      {error && <p className="cc-notice cc-notice--error" role="alert">{error}</p>}
    </div>
    <div className="cc-account-confirm">
      <button type="button" className="cc-button cc-button--secondary" disabled={busy !== ''} aria-label={`${item.pinned ? 'Unpin' : 'Pin'} ${item.path}`}
        onClick={() => act(item.pinned ? 'unpin' : 'pin')}>{item.pinned ? 'Unpin' : 'Pin'}</button>
      <button type="button" className="cc-button cc-button--ghost" disabled={busy !== ''} aria-label={`Evict ${item.path}`}
        onClick={() => act('evict')}>{busy === 'evict' ? 'Evicting…' : 'Evict'}</button>
    </div>
  </li>;
}

export default function FridgeCache({ cache, error, reload, setCache, labels, artworkId = null }) {
  const [showAll, setShowAll] = useState(false);
  const listed = cache?.items || [];
  const artwork = listed.filter((item) => artworkId && item.library_id === artworkId);
  const items = artwork.length > 0 ? listed.filter((item) => item.library_id !== artworkId) : listed;
  const visibleItems = showAll ? items : items.slice(0, INITIAL_VISIBLE);
  const cap = cache?.cap_bytes || 0;

  return <section className="cc-account-section fridge-section" aria-labelledby="fridge-cache-heading">
    <h2 id="fridge-cache-heading">Hot cache</h2>
    <p className="cc-account-muted">Opened files stay here, unencrypted, until they expire or you evict them. Pinned files never expire.</p>
    {error && <p role="alert" className="cc-notice cc-notice--error">{error} <button type="button" className="cc-button cc-button--ghost" onClick={reload}>Retry</button></p>}
    {cache === null ? !error && <p role="status" className="cc-account-muted">Loading the cache…</p> : <>
      <div className="cc-fridge-bar" role="img"
        aria-label={`${formatBytes(cache.used_bytes)} used and ${formatBytes(cache.reserved_bytes)} reserved of ${formatBytes(cap)}`}>
        <span className="cc-fridge-bar-used" style={{ width: share(cache.used_bytes, cap) }} />
        <span className="cc-fridge-bar-reserved" style={{ width: share(cache.reserved_bytes, cap) }} />
      </div>
      <p className="cc-account-muted">{formatBytes(cache.used_bytes)} used · {formatBytes(cache.reserved_bytes)} reserved · {formatBytes(cache.pinned_bytes)} pinned · {formatBytes(cap)} cap</p>
      {listed.length === 0 ? <p className="cc-account-muted">The cache is empty.</p>
        : <>
          <ul className="cc-account-connections">
            {visibleItems.map((item) => <CacheItem key={item.item_id} item={item} label={labels[item.library_id]}
              onChanged={(changed) => { setCache((current) => (current ? { ...current, items: current.items.map((entry) => (entry.item_id === changed.item_id ? changed : entry)) } : current)); reload(); }}
              onRemoved={(id) => { setCache((current) => (current ? { ...current, items: current.items.filter((entry) => entry.item_id !== id) } : current)); reload(); }} />)}
          </ul>
          {artwork.length > 0 && (
            <p className="cc-account-muted">Poster artwork · {artwork.length} {artwork.length === 1 ? 'file' : 'files'} · {formatBytes(artwork.reduce((sum, item) => sum + item.size, 0))}</p>
          )}
          {!showAll && items.length > INITIAL_VISIBLE && (
            <button type="button" className="cc-button cc-button--ghost" onClick={() => setShowAll(true)}>
              Show all {items.length}
            </button>
          )}
        </>}
    </>}
  </section>;
}
