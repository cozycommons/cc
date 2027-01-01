import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useCozyAuth } from '../auth/useCozyAuth';
import SiteHeader from '../components/SiteHeader.jsx';
import { registerPageAgent } from '../components/ui/agent.js';
import { Button } from '../components/ui/button.jsx';
import { SmartHomeIcon } from '../projects/ProjectIcons.jsx';
import ApartmentView from './ApartmentView.jsx';
import { readHome } from './homeStatus.js';
import { fetchHomeState, resetHomeApiCache, rotateHomeToken } from './smartHomeApi';
import '../design/commons-theme.css';
import './smart-home.css';

const REFRESH_MS = 15_000;

async function loadSample() {
  const { createSandboxSim, sandboxToApiState } = await import('./sandboxEngine.js');
  const state = sandboxToApiState(createSandboxSim());
  return { ...state, snapshot: { ...state.snapshot, received_at: new Date().toISOString() } };
}

function Page({ children }) {
  return (
    <div className="commons-theme sh-home">
      <SiteHeader product="Smart Home" to="/smart-home" icon={<SmartHomeIcon />} />
      <main>{children}</main>
    </div>
  );
}

function Connect({ supabase, hasToken, onAccountChanged }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function create() {
    setBusy(true);
    setError('');
    try {
      setToken((await rotateHomeToken(supabase)).token);
    } catch (reason) {
      if (reason.accountChanged) onAccountChanged(reason);
      setError(reason.message || 'Couldn’t create a key. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="sh-connect" aria-label="Connect your home">
      {token ? (
        <>
          <p>Paste this key into Home Assistant. It is shown only once.</p>
          <code data-agent-secret>{token}</code>
        </>
      ) : hasToken ? (
        <p>Your key is ready. This page fills in when your home sends its first update.</p>
      ) : (
        <>
          <p>Create a key so Home Assistant can send updates here. This page can’t control your home.</p>
          <Button type="button" disabled={busy} onClick={create}>Create connection key</Button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function useHomeState({ sample, user, supabase, refreshIdentity }) {
  const [result, setResult] = useState({ owner: null, state: null, error: '', at: 0 });
  const owner = sample ? 'sample' : user?.id ?? null;
  // Raised when the account is refused, so answers to earlier requests cannot bring its home back.
  const refusals = useRef(0);

  const forget = useCallback((reason) => {
    refusals.current += 1;
    setResult({ owner, state: null, error: reason.message, at: Date.now() });
    // The standalone app has to ask who is signed in. On Commons the Supabase client reports it.
    void refreshIdentity?.();
  }, [owner, refreshIdentity]);

  const load = useCallback(async (isCurrent = () => true) => {
    const started = refusals.current;
    const wanted = () => isCurrent() && started === refusals.current;
    try {
      const state = await (sample ? loadSample() : fetchHomeState(supabase));
      if (wanted()) setResult({ owner, state, error: '', at: Date.now() });
    } catch (reason) {
      if (!wanted()) return;
      if (reason.accountChanged) {
        forget(reason);
        return;
      }
      setResult((previous) => ({
        owner,
        state: previous.owner === owner ? previous.state : null,
        error: reason.message || 'Couldn’t load your home.',
        at: Date.now(),
      }));
    }
  }, [forget, owner, sample, supabase]);

  useEffect(() => {
    if (!owner) {
      resetHomeApiCache();
      return undefined;
    }
    let current = true;
    const refresh = () => load(() => current);
    refresh();
    const timer = sample ? null : window.setInterval(refresh, REFRESH_MS);
    return () => {
      current = false;
      window.clearInterval(timer);
    };
  }, [load, owner, sample]);

  return { ...(result.owner === owner ? result : { state: null, error: '', at: 0 }), reload: load, forget };
}

export default function SmartHomeApp() {
  const { loading, user, supabase, signIn, refreshIdentity } = useCozyAuth();
  const [params, setParams] = useSearchParams();
  const sample = params.has('sample');
  const signedOut = !loading && !user;
  const { state, error, at, reload, forget } = useHomeState({ sample: sample || signedOut, user, supabase, refreshIdentity });
  const home = useMemo(() => readHome(state, at), [state, at]);
  const room = home.rooms.find(({ id }) => id === params.get('room')) ?? home.rooms[0];

  useEffect(() => registerPageAgent(), []);

  function selectRoom(id) {
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set('room', id);
      return next;
    }, { replace: true });
  }

  if (signedOut && !sample) {
    return (
      <Page>
        <h1>See your apartment at a glance</h1>
        <div className="sh-actions">
          <Button type="button" onClick={signIn}>Sign in with Google</Button>
          <Link to="?sample">View a sample apartment</Link>
        </div>
        <div className="sh-preview" inert><ApartmentView rooms={home.rooms} /></div>
      </Page>
    );
  }

  if (!state) {
    return (
      <Page>
        {error ? (
          <>
            <h1>Couldn’t load your home</h1>
            <p role="alert">{error}</p>
            <div className="sh-actions"><Button type="button" onClick={() => reload()}>Try again</Button></div>
          </>
        ) : (
          <div className="sh-loading" role="status" aria-label="Loading your home"><span /><span /></div>
        )}
      </Page>
    );
  }

  if (!home.connected) {
    return (
      <Page>
        <h1>Connect your home</h1>
        <Connect key={user?.id} supabase={supabase} hasToken={state.profile.has_ingest_token} onAccountChanged={forget} />
        <div className="sh-actions"><Link to="?sample">View a sample apartment</Link></div>
      </Page>
    );
  }

  return (
    <Page>
      <h1 className={home.urgent ? 'sh-urgent' : undefined} aria-live="polite">{home.headline}</h1>
      <p className="sh-updated">
        {sample ? <>Sample apartment. <Link to="/smart-home/simulator">Open the simulator</Link></> : home.updated}
        {!sample && home.source === 'simulated' && '. These readings are simulated.'}
        {!sample && home.source === 'hybrid' && '. Some readings are simulated.'}
      </p>
      {(home.alerts.length > 0 || error) && (
        <ul className="sh-alerts">
          {error && <li>Couldn’t refresh. Showing the last update.</li>}
          {home.alerts.map((alert) => <li key={alert}>{alert}</li>)}
        </ul>
      )}
      <ApartmentView rooms={home.rooms} selectedId={room?.id} onSelect={selectRoom} />
      {room && (
        <section className="sh-detail" aria-label="Selected room" aria-live="polite">
          <div>
            <h2>{room.name}</h2>
            <p>{room.detail}</p>
          </div>
          {room.temperature !== null && <strong>{room.temperature}°</strong>}
        </section>
      )}
    </Page>
  );
}
