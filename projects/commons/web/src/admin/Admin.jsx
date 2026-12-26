import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ChartColumn, ChevronLeft } from 'lucide-react';
import { Button, registerPageAgent } from '@/components/ui';
import { getClient } from '../supabase.js';
import { startGoogleSignIn } from '../auth/googleSignIn.js';
import SiteHeader from '../components/SiteHeader.jsx';
import { adminRequest } from './api.js';
import { Loading, RequestError } from './AdminControls.jsx';
import Analytics from './Analytics.jsx';
import ConnectAgent from './ConnectAgent.jsx';
import Projects from './Projects.jsx';
import TestAccounts from './TestAccounts.jsx';
import Usage from './Usage.jsx';
import Users from './Users.jsx';
import { useSwipe } from './useSwipe.js';
import FactoryAdmin from './FactoryAdmin.jsx';
import '../design/commons-theme.css';
import '@cozy/design-system/cozy-wabi/quiet.css';
import './admin.css';

const sections = { analytics: 'Usage', users: 'People', projects: 'Apps', testers: 'Agents' };
const order = Object.keys(sections);

function Factory({ start, onAccessLost }) {
  const [open, setOpen] = useState(start);
  return <details className="admin-disclosure admin-factory" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Factory requests</summary>
    {open && <FactoryAdmin onAccessLost={onAccessLost} />}
  </details>;
}

export default function Admin() {
  const [params, setParams] = useSearchParams();
  const project = params.get('project');
  const requested = params.get('section');
  const section = requested === 'apps' ? 'projects' : requested === 'people' ? 'users' : requested === 'factory' ? 'testers'
    : Object.hasOwn(sections, requested) ? requested : params.has('project') ? 'projects' : 'analytics';
  const connect = section === 'testers' ? params.get('connect') : null;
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

  function sectionLink(next) {
    const search = new URLSearchParams(params);
    search.set('section', next);
    search.delete('view');
    if (next !== 'projects') search.delete('project');
    return { search: `?${search}` };
  }

  const queries = section === 'analytics' && params.get('view') === 'queries';
  const pages = useRef(null);
  const goTo = useRef(null);
  goTo.current = (next) => setParams(new URLSearchParams(sectionLink(order[next]).search));
  const [swipeTo] = useState(() => (next) => goTo.current(next));
  useSwipe(pages, { index: order.indexOf(section), count: order.length, onChange: swipeTo, enabled: access === 'allowed' && !connect && !queries });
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
        <nav className="admin-nav" aria-label="Admin sections">
          {Object.entries(sections).map(([key, label]) => <Link key={key} to={sectionLink(key)} aria-current={section === key ? 'page' : undefined}>{label}</Link>)}
        </nav>
        <div ref={pages} className="admin-pages">
          {queries && <>
            <Link className="admin-back-link" to={sectionLink('analytics')}><ChevronLeft size={18} aria-hidden="true" />Usage</Link>
            <Analytics active onAccessLost={accessLost} />
          </>}
          {opened.includes('analytics') && !queries && <div hidden={section !== 'analytics'}>
            <Usage onAccessLost={accessLost} more={<Link className="admin-more" to="?section=analytics&view=queries">Saved queries and SQL</Link>} />
          </div>}
          {opened.includes('users') && <div hidden={section !== 'users'}><Users onAccessLost={recheck} onRoleChanged={recheck} /></div>}
          {opened.includes('projects') && <div hidden={section !== 'projects'}><Projects project={project} peopleLink={sectionLink('users')} onAccessLost={recheck} onSelect={(slug) => {
            const search = new URLSearchParams(params);
            search.set('section', 'projects');
            if (slug) search.set('project', slug);
            else search.delete('project');
            setParams(search);
          }} /></div>}
          {opened.includes('testers') && <div hidden={section !== 'testers'}>
            <TestAccounts onAccessLost={accessLost} />
            <Factory start={requested === 'factory'} onAccessLost={accessLost} />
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
