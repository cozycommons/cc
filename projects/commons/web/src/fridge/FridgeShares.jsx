import React, { useCallback, useEffect, useState } from 'react';
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog';
import { X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { commonsRequest } from '../components/commonsIdentity.js';
import { displayTitle, problem } from './fridgeContent.js';

export default function FridgeShares({ item, title, open, onOpenChange }) {
  const [grants, setGrants] = useState(null);
  const [readers, setReaders] = useState([]);
  const [grantee, setGrantee] = useState('');
  const [days, setDays] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const shownTitle = title || displayTitle(item, null);

  const load = useCallback(async () => {
    if (!item) return;
    setError('');
    try {
      const res = await commonsRequest(`/fridge/library/${encodeURIComponent(item.library_id)}/grants`);
      setGrants(res.grants || []);
    } catch (err) {
      setError(problem(err));
    }
  }, [item]);

  useEffect(() => {
    if (!open || !item) return undefined;
    setGrants(null);
    setNotice('');
    setError('');
    load();
    let gone = false;
    commonsRequest('/account/test-accounts/summary').then((answer) => {
      if (!gone) setReaders((answer?.test_accounts || []).filter((entry) => entry.opens_everything).map((entry) => entry.label));
    }, () => { if (!gone) setReaders([]); });
    return () => { gone = true; };
  }, [open, item, load]);

  if (!item) return null;

  const submit = async (event) => {
    event.preventDefault();
    const cleaned = grantee.trim();
    if (!cleaned) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const body = { grantee: cleaned };
      if (days) body.expires_in_days = Number(days);
      const created = await commonsRequest(`/fridge/library/${encodeURIComponent(item.library_id)}/grants`, {
        method: 'POST',
        body,
      });
      setGrantee('');
      setNotice(`Granted read access to ${created.grantee_name || created.grantee_user_id}.`);
      await load();
    } catch (err) {
      if (err?.code === 'not_found') setError('No Commons member matched that email, username, or ID.');
      else if (err?.code === 'invalid_request') setError('Enter another Commons member (not yourself).');
      else setError(problem(err));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (grant) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await commonsRequest(
        `/fridge/library/${encodeURIComponent(item.library_id)}/grants/${encodeURIComponent(grant.grant_id)}`,
        { method: 'DELETE' },
      );
      setNotice(`Revoked access for ${grant.grantee_name || grant.grantee_user_id}.`);
      await load();
    } catch (err) {
      setError(problem(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => onOpenChange(nextOpen)}>
      <DialogBackdrop />
      <DialogContent className="fridge-vod-surface fridge-dialog-content">
        <div className="fridge-dialog-head">
          <div>
            <DialogTitle>Share {shownTitle}</DialogTitle>
            <DialogDescription>
              Granted members can browse and stream this library through Cozy Commons without accessing your Drive, keys, or other libraries. Revoking takes effect immediately.
            </DialogDescription>
          </div>
          <DialogClose variant="ghost" className="fridge-pill fridge-pill--ghost fridge-pill--icon" aria-label="Close sharing dialog">
            <X aria-hidden="true" />
          </DialogClose>
        </div>
        <section className="cc-fridge-shares" aria-label={`Share ${shownTitle}`}>
          <form className="cc-fridge-share-form" onSubmit={submit}>
            <label className="cc-fridge-share-form__grantee">
              <span>Member email, username, or ID</span>
              <input
                type="text"
                value={grantee}
                onChange={(e) => setGrantee(e.target.value)}
                placeholder="friend@example.com or @username"
                disabled={busy}
                required
              />
            </label>
            <label className="cc-fridge-share-form__expiry">
              <span>Expiration</span>
              <select value={days} onChange={(e) => setDays(e.target.value)} disabled={busy}>
                <option value="">Never expires</option>
                <option value="7">7 days</option>
                <option value="30">30 days</option>
                <option value="90">90 days</option>
              </select>
            </label>
            <button type="submit" className="cc-button cc-button--primary cc-fridge-share-form__submit" disabled={busy || !grantee.trim()}>
              Grant access
            </button>
          </form>
          {notice && <p role="status" className="cc-notice">{notice}</p>}
          {error && <p role="alert" className="cc-notice cc-notice--error">{error}</p>}
          {readers.length > 0 && (
            <p className="cc-account-muted">
              Your test accounts can open this too, because they open everything in your Fridge: {readers.join(', ')}. Change that in <Link to="/admin?section=testers">Test accounts</Link>.
            </p>
          )}
          {grants === null ? !error && <p role="status" className="cc-account-muted">Loading grants…</p>
            : grants.length === 0 ? <p className="cc-account-muted">{readers.length > 0 ? 'Not shared with any other members.' : 'Private to you — no other members have access.'}</p>
              : <ul className="cc-account-connections">
                {grants.map((grant) => <li key={grant.grant_id} className="cc-account-connection">
                  <div>
                    <strong>{grant.grantee_name || grant.grantee_user_id}</strong>
                    <span className="cc-account-muted">
                      {grant.expires_at ? ` · Expires ${grant.expires_at.slice(0, 10)}` : ' · Never expires'}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="cc-button cc-button--ghost"
                    disabled={busy}
                    aria-label={`Revoke ${grant.grantee_name || grant.grantee_user_id}`}
                    onClick={() => revoke(grant)}
                  >
                    Revoke
                  </button>
                </li>)}
              </ul>}
        </section>
      </DialogContent>
    </Dialog>
  );
}
