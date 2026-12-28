import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import SiteHeader from '../components/SiteHeader.jsx';
import { getUrl } from '../api.js';
import { getClient } from '../supabase.js';
import { refreshCommonsIdentity, safeReturnTo } from '../components/commonsIdentity.js';
import '@cozy/design-system/commons/components.css';
import '../design/commons-theme.css';
import './account.css';

const defaultNavigate = (url) => window.location.replace(url);

function isTestUser(user) {
  return Boolean(
    user?.app_metadata?.commons_test_account === true
    || (typeof user?.email === 'string' && user.email.toLowerCase().endsWith('@testers.cozycommons.invalid')),
  );
}

function safeNext(raw) {
  const safe = safeReturnTo(raw);
  if (!safe) return '/';
  const lower = safe.toLowerCase();
  if (lower === '/admin' || lower.startsWith('/admin/')) return '/';
  return safe;
}

export default function TesterLogin({ navigate = defaultNavigate } = {}) {
  useEffect(() => {
    document.body.classList.add('commons-theme', 'cc-account-body');
    return () => document.body.classList.remove('commons-theme', 'cc-account-body');
  }, []);
  const [status, setStatus] = useState('loading');
  const [error, setError] = useState('');
  const [existingEmail, setExistingEmail] = useState('');
  const pendingRef = useRef({ code: '', next: '/' });

  const redeem = useCallback(async (code, next) => {
    setStatus('loading');
    setError('');
    try {
      const response = await fetch(`${getUrl()}/account/tester-login/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(typeof payload.detail === 'string'
          ? payload.detail
          : 'This sign-in link has expired or was already used.');
      }
      const supabase = getClient();
      const { error: sessionError } = await supabase.auth.setSession({
        access_token: payload.access_token,
        refresh_token: payload.refresh_token,
      });
      if (sessionError) throw sessionError;
      await refreshCommonsIdentity();
      setStatus('done');
      navigate(next);
    } catch (err) {
      setStatus('error');
      setError(err?.message || 'Could not sign in with that test link.');
    }
  }, [navigate]);

  useEffect(() => {
    let active = true;
    const rawHash = window.location.hash.replace(/^#/, '');
    const params = new URLSearchParams(rawHash);
    const code = params.get('code') || '';
    const next = safeNext(params.get('next'));
    try {
      window.history.replaceState(null, '', window.location.pathname);
    } catch {
      // ignore restricted history environments
    }

    if (!code) {
      setStatus('error');
      setError('Missing sign-in code. Generate a fresh link from Admin → Test accounts.');
      return () => { active = false; };
    }

    pendingRef.current = { code, next };
    (async () => {
      try {
        const supabase = getClient();
        const sessionRes = typeof supabase.auth.getSession === 'function'
          ? await supabase.auth.getSession()
          : { data: { session: null } };
        const currentUser = sessionRes?.data?.session?.user;
        if (active && currentUser && !currentUser.is_anonymous && !isTestUser(currentUser)) {
          setExistingEmail(currentUser.email || 'your account');
          setStatus('confirm');
          return;
        }
      } catch {
        // fall through to redeem when no active session can be read
      }
      if (active) await redeem(code, next);
    })();

    return () => { active = false; };
  }, [redeem]);

  return (
    <div className="cc-page cc-account-page">
      <SiteHeader product="Account" to="/account" />
      <main id="account-main">
        <h1>Test account sign-in</h1>
        <section className="cc-account-section">
          {status === 'loading' && <p role="status" className="cc-account-muted">Signing in as test account…</p>}
          {status === 'confirm' && (
            <>
              <p>You are currently signed in as <strong>{existingEmail}</strong>. Continuing will replace this browser’s session with the test account.</p>
              <div className="cc-account-confirm">
                <button
                  type="button"
                  className="cc-button cc-button--primary"
                  onClick={() => redeem(pendingRef.current.code, pendingRef.current.next)}
                >
                  Switch to test account
                </button>
                <Link className="cc-button cc-button--ghost" to="/account">Keep current sign-in</Link>
              </div>
            </>
          )}
          {status === 'done' && <p role="status" className="cc-account-muted">Signed in. Opening Cozy Commons…</p>}
          {status === 'error' && (
            <>
              <p role="alert" className="cc-notice cc-notice--error">{error}</p>
              <p className="cc-account-muted"><Link to="/account">Go to Account</Link></p>
            </>
          )}
        </section>
      </main>
    </div>
  );
}
