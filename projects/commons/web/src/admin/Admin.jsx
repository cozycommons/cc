import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ChartColumn, ChevronLeft } from 'lucide-react';
import { Button, registerPageAgent } from '@/components/ui';
import { getClient } from '../supabase.js';
import { startGoogleSignIn } from '../auth/googleSignIn.js';
import SiteHeader from '../components/SiteHeader.jsx';
import { adminRequest } from './api.js';
import { Loading, RequestError } from './AdminControls.jsx';
import Access from './Access.jsx';
import Analytics from './Analytics.jsx';
import ConnectAgent from './ConnectAgent.jsx';
import Usage from './Usage.jsx';
import { useSwipe } from './useSwipe.js';
import '../design/commons-theme.css';
import '@cozy/design-system/cozy-wabi/quiet.css';
import './admin.css';

const sections = { access: 'Access', analytics: 'Usage' };
const order = Object.keys(sections);

export default function Admin() {
  const [params, setParams] = useSearchParams();
  const requested = params.get('section');
  const section = requested === 'analytics' ? 'analytics' : 'access';
  const project = section === 'access' && !['testers', 'factory', 'access', 'users'].includes(requested) ? params.get('project') : null;
  const page = project ? 'app' : ['testers', 'factory'].includes(requested) ? requested : 'home';
  const connect = page === 'testers' ? params.get('connect') : null;
  const [access, setAccess] = useState('loading');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const recheck = useCallback(() => setRevision((value) => value + 1), []);

  const sessionCheck = useRef(null);
  const accessLost = useCallback((status) => {
    sessionCheck.current?.abort();
    setError('');
    setAccess(status === 401 ? 'signed-out' : 'denied');
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    sessionCheck.current = controller;
    setError('');
    adminRequest('/session', { signal: controller.signal }).then(() => {
      if (!controller.signal.aborted) setAccess('allowed');
    }).catch((err) => {
      if (controller.signal.aborted) return;
      if (err.status === 401) setAccess('signed-out');
      else if (err.status === 403) setAccess('denied');
      else { setAccess('error'); setError(err.message); }
    });
    return () => controller.abort();
  }, [revision]);

  useEffect(() => {
    let timer;
    let subscription;
    let person;
    try {
      subscription = getClient().auth.onAuthStateChange((event, session) => {
        const samePerson = Boolean(session) && session.user?.id === person;
        person = session?.user?.id;
        if (event === 'INITIAL_SESSION') return;
        // Supabase repeats SIGNED_IN whenever this tab comes back into view.
        if (!samePerson) setAccess('loading');
        clearTimeout(timer);
        timer = setTimeout(recheck, 0);
      }).data.subscription;
    } catch {
      return undefined;
    }
    return () => { clearTimeout(timer); subscription?.unsubscribe(); };
  }, [recheck]);

  useEffect(() => {
    if (access === 'allowed') return registerPageAgent();
  }, [access]);

  const linkTo = (next, slug) => ({ search: `?${new URLSearchParams({ section: next, ...(slug && { project: slug }) })}` });
  const queries = section === 'analytics' && params.get('view') === 'queries';
  const pages = useRef(null);
  const goTo = useRef(null);
  goTo.current = (next) => setParams({ section: order[next] });
  const [swipeTo] = useState(() => (next) => goTo.current(next));
  useSwipe(pages, { index: order.indexOf(section), count: order.length, onChange: swipeTo, enabled: access === 'allowed' && page === 'home' && !queries });
  const [opened, setOpened] = useState([section]);
  if (!opened.includes(section)) setOpened([...opened, section]);

  async function signIn() {
    try {
      const { error: authError } = await startGoogleSignIn(getClient());
      if (authError) throw authError;
    } catch (err) { setError(err.message); }
  }

  async function signOut() {
    try {
      const { error: authError } = await getClient().auth.signOut();
      if (authError) throw authError;
      recheck();
    } catch (err) { setError(err.message); }
  }

  return <div className="commons-theme commons-quiet admin-workspace" data-theme="light">
    <SiteHeader product="Admin" to="/admin" icon={<ChartColumn size={22} />} />
    <main className="admin-main">
      {!connect && <h1 className="sr-only">Admin</h1>}
      {access === 'allowed' && connect ? <ConnectAgent code={connect} onAccessLost={accessLost} /> : access === 'allowed' ? <>
        {page === 'home' && !queries && <nav className="admin-nav" aria-label="Admin sections">
          {Object.entries(sections).map(([key, label]) => <Link key={key} to={linkTo(key)} aria-current={section === key ? 'page' : undefined}>{label}</Link>)}
        </nav>}
        <div ref={pages} className="admin-pages">
          {queries && <>
            <Link className="admin-back-link" to={linkTo('analytics')}><ChevronLeft size={18} aria-hidden="true" />Usage</Link>
            <Analytics active onAccessLost={accessLost} />
          </>}
          {opened.includes('analytics') && !queries && <div hidden={section !== 'analytics'}>
            <Usage onAccessLost={accessLost} more={<Link className="admin-more" to="?section=analytics&view=queries">Custom queries</Link>} />
          </div>}
          {opened.includes('access') && <div hidden={section !== 'access'}>
            <Access page={page} project={project} linkTo={linkTo} onAccessLost={accessLost} onRecheck={recheck} />
          </div>}
        </div>
      </> : <section className={connect ? 'admin-connect' : 'admin-panel'}>
        {connect && <><h1>Connect an agent</h1><p>Sign in, then tap Allow.</p></>}
        {access === 'loading' && <Loading label="Loading admin" />}
        {access === 'signed-out' && <Button onClick={signIn}>Sign in with Google</Button>}
        {access === 'denied' && <><p>Access denied</p><Button variant="outline" onClick={signOut}>Sign out</Button></>}
        {error && <RequestError error={error} onRetry={access === 'error' ? recheck : undefined} />}
      </section>}
    </main>
  </div>;
}
