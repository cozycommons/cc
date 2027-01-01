import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import SiteHeader from '../components/SiteHeader.jsx';
import PlayerAvatar from '../dice/components/PlayerAvatar.jsx';
import { AVATAR_IMAGE_MAX_EDGE, compactImage, uniqueImageFolder } from '../dice/imageUpload.js';
import { connectorUrl } from '../connect/Connect.jsx';
import { PROJECT_SHELVES } from '../projects/projectCatalog.js';
import CliAuth from './CliAuth.jsx';
import Fridge from './Fridge.jsx';
import {
  accountRequest, commonsSupabase, returnToFromReferrer, safeReturnTo, showCommonsProfile, signInToCommons, signOutOfCommons, useCommonsIdentity,
} from '../components/commonsIdentity.js';
import '@cozy/design-system/commons/components.css';
import '../design/commons-theme.css';
import './account.css';

// Avatars share Dice's bucket and `<uid>/` policy, so a photo set here is the Dice photo too.
const AVATAR_BUCKET = 'dice-profile-photos';

const day = (value) => (value ? new Date(value).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '');

function Profile({ profile }) {
  const [name, setName] = useState(profile.display_name);
  const [editing, setEditing] = useState(false);
  const [username, setUsername] = useState(profile.username || '');
  const [editingUsername, setEditingUsername] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { if (!editing) setName(profile.display_name); }, [profile.display_name, editing]);
  useEffect(() => { if (!editingUsername) setUsername(profile.username || ''); }, [profile.username, editingUsername]);

  const save = async (changes, what) => {
    setBusy(what); setError('');
    try {
      showCommonsProfile(await accountRequest('/profile', { method: 'PATCH', body: changes }));
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    } finally { setBusy(''); }
  };
  const saveName = async (event) => {
    event.preventDefault();
    if (await save({ display_name: name.trim() }, 'name')) setEditing(false);
  };
  const saveUsername = async (event) => {
    event.preventDefault();
    const cleaned = username.trim().replace(/^@+/, '').toLowerCase();
    if (await save({ username: cleaned }, 'username')) setEditingUsername(false);
  };
  const uploadPhoto = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setBusy('photo'); setError('');
    try {
      const supabase = commonsSupabase();
      const image = await compactImage(file, { maxEdge: AVATAR_IMAGE_MAX_EDGE, quality: 0.8 });
      const path = `${uniqueImageFolder(profile.user_id)}/avatar.webp`;
      const { error: uploadError } = await supabase.storage.from(AVATAR_BUCKET)
        .upload(path, image, { contentType: 'image/webp', cacheControl: '31536000', upsert: false });
      if (uploadError) throw uploadError;
      const { data } = supabase.storage.from(AVATAR_BUCKET).getPublicUrl(path);
      await save({ avatar_url: data.publicUrl }, 'photo');
    } catch (err) {
      setError(/^(Use a |Image must|That image|This browser)/.test(err?.message || '') ? err.message : 'Could not upload that photo.');
      setBusy('');
    }
  };

  return <section aria-labelledby="profile-heading" className="cc-account-section">
    <h2 id="profile-heading">Profile</h2>
    <div className="cc-account-profile">
      <PlayerAvatar profile={profile} size={72} linkToProfile={false} />
      <div className="cc-account-profile-fields">
        {editing ? <form onSubmit={saveName} className="cc-account-name-form">
          <input className="cc-input" aria-label="Display name" autoFocus required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} />
          <button type="submit" className="cc-button cc-button--primary" disabled={busy !== '' || !name.trim()}>{busy === 'name' ? 'Saving…' : 'Save'}</button>
          <button type="button" className="cc-button cc-button--ghost" disabled={busy === 'name'} onClick={() => setEditing(false)}>Cancel</button>
        </form> : <p className="cc-account-name"><strong>{profile.display_name}</strong>
          <button type="button" className="cc-button cc-button--ghost" onClick={() => setEditing(true)}>Edit name</button></p>}
        {editingUsername ? <form onSubmit={saveUsername} className="cc-account-name-form">
          <input className="cc-input" aria-label="Profile handle" autoFocus required minLength={2} maxLength={30}
            placeholder="matt" value={username} onChange={(event) => setUsername(event.target.value)} />
          <button type="submit" className="cc-button cc-button--primary" disabled={busy !== '' || username.trim().replace(/^@+/, '').length < 2}>
            {busy === 'username' ? 'Saving…' : 'Save handle'}
          </button>
          <button type="button" className="cc-button cc-button--ghost" disabled={busy === 'username'} onClick={() => setEditingUsername(false)}>Cancel</button>
        </form> : <p className="cc-account-name">
          <span className="cc-account-muted">
            {profile.username
              ? <Link to={`/tape/@${encodeURIComponent(profile.username)}`}>@{profile.username}</Link>
              : 'No profile handle set'}
          </span>
          <button type="button" className="cc-button cc-button--ghost" onClick={() => setEditingUsername(true)}>
            {profile.username ? 'Edit handle' : 'Claim handle'}
          </button>
        </p>}
        {profile.email && <p className="cc-account-muted">{profile.email}</p>}
        <div className="cc-account-photo">
          <label className="cc-button cc-button--secondary" aria-disabled={busy !== '' || undefined}>
            {busy === 'photo' ? 'Uploading…' : 'Change photo'}
            <input type="file" accept="image/jpeg,image/png,image/webp" disabled={busy !== ''} onChange={uploadPhoto} />
          </label>
          {profile.avatar_url && <button type="button" className="cc-button cc-button--ghost" disabled={busy !== ''} onClick={() => save({ avatar_url: null }, 'photo')}>Remove photo</button>}
        </div>
        {error && <p className="cc-notice cc-notice--error" role="alert">{error}</p>}
      </div>
    </div>
    <p className="cc-account-muted">Your name and photo show in Cozy Commons project headers, including <Link to="/arcade">Arcade</Link>.</p>
  </section>;
}

function Connection({ connection, onDisconnect }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const name = connection.client_name || 'Unnamed agent';
  const disconnect = async () => {
    setBusy(true); setError('');
    try { await onDisconnect(connection.id); } catch (err) { setError(err.message); setBusy(false); }
  };
  const edits = (connection.scopes || []).includes('commons:edit');
  return <li className="cc-account-connection">
    <div>
      <strong>{name}</strong>{connection.redirect_host && <span className="cc-account-muted"> · {connection.redirect_host}</span>}
      <p className="cc-account-muted">{edits ? 'Read and save changes' : 'Read only'} · Connected {day(connection.approved_at)}{connection.last_used_at ? ` · Used ${day(connection.last_used_at)}` : ''}</p>
      {error && <p className="cc-notice cc-notice--error" role="alert">{error}</p>}
    </div>
    {confirming
      ? <div className="cc-account-confirm" role="group" aria-label={`Disconnect ${name}?`}>
        <button type="button" className="cc-button cc-button--destructive" disabled={busy} onClick={disconnect}>{busy ? 'Disconnecting…' : `Disconnect ${name}`}</button>
        <button type="button" className="cc-button cc-button--ghost" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
      </div>
      : <button type="button" className="cc-button cc-button--secondary" onClick={() => setConfirming(true)}>Disconnect</button>}
  </li>;
}

function Agents() {
  const url = connectorUrl();
  const [connections, setConnections] = useState(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const load = useCallback(async () => {
    setError('');
    try { setConnections(await accountRequest('/connections')); } catch (err) { setError(err.message); setConnections([]); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const disconnect = async (id) => {
    await accountRequest(`/connections/${id}`, { method: 'DELETE' });
    setConnections((current) => current.filter((connection) => connection.id !== id));
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(url); setCopied('Copied'); } catch { setCopied('Select the URL and copy it.'); }
  };

  return <section aria-labelledby="agents-heading" id="agents" className="cc-account-section">
    <h2 id="agents-heading">Connected agents</h2>
    <p>Add this URL to Claude, ChatGPT or any MCP client with OAuth. One connection covers every project. <Link to="/connect">Setup steps</Link></p>
    <div className="cc-account-copy">
      <input className="cc-input" aria-label="Connector URL" readOnly value={url} onFocus={(event) => event.target.select()} />
      <button type="button" className="cc-button cc-button--primary" onClick={copy}>{copied === 'Copied' ? 'Copied' : 'Copy'}</button>
    </div>
    <p role="status" className="cc-account-muted cc-account-status">{copied}</p>
    {error && <p className="cc-notice cc-notice--error" role="alert">{error} <button type="button" className="cc-button cc-button--ghost" onClick={load}>Retry</button></p>}
    {connections === null ? <p role="status" className="cc-account-muted">Loading connections…</p>
      : connections.length ? <ul className="cc-account-connections">{connections.map((connection) =>
        <Connection key={connection.id} connection={connection} onDisconnect={disconnect} />)}</ul>
        : !error && <p className="cc-account-muted">No agents connected.</p>}
    <p className="cc-account-muted">Agent names are reported by the agent itself; the host beside each one shows where it signs in.</p>
  </section>;
}

// Services the user signs in to on this page. The password goes only to our API, never to an agent.
const PASSWORD_SERVICES = [
  { id: 'beli', name: 'Beli', login: 'Beli email or phone' },
  { id: 'resy', name: 'Resy', login: 'Resy email', type: 'email' },
];

function PasswordAccount({ service, account, openOnLoad, onConnected }) {
  const [open, setOpen] = useState(openOnLoad && !account);
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const row = useRef(null);
  // The page's own hash scroll runs before this row exists, so an agent's #<service> link lands here.
  useEffect(() => { if (openOnLoad) row.current?.scrollIntoView?.(); }, [openOnLoad]);
  const close = () => { setOpen(false); setPassword(''); setError(''); };
  const submit = async (event) => {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      const result = await accountRequest(`/linked-accounts/${service.id}`, { method: 'POST', body: { login: login.trim(), password } });
      onConnected(result.account);
      setLogin(''); close();
    } catch (err) { setError(err.message); } finally { setBusy(false); setPassword(''); }
  };
  return <li className="cc-account-connection" id={service.id} ref={row}>
    <div>
      <strong>{service.name}</strong>
      <p className="cc-account-muted">{account ? 'Connected' : 'Not connected'}</p>
      {open && <form className="cc-account-login" onSubmit={submit}>
        <input className="cc-input" type={service.type || 'text'} aria-label={service.login} placeholder={service.login} autoComplete="username"
          required maxLength={200} value={login} onChange={(event) => setLogin(event.target.value)} />
        <input className="cc-input" type="password" aria-label={`${service.name} password`} placeholder={`${service.name} password`} autoComplete="current-password"
          required maxLength={200} value={password} onChange={(event) => setPassword(event.target.value)} />
        <div className="cc-account-confirm">
          <button type="submit" className="cc-button cc-button--primary" disabled={busy || !login.trim() || !password}>
            {busy ? `Checking with ${service.name}…` : account ? 'Save password' : `Connect ${service.name}`}</button>
          <button type="button" className="cc-button cc-button--ghost" disabled={busy} onClick={close}>Cancel</button>
        </div>
        <p className="cc-account-muted">Stored encrypted and used only for your {service.name} requests.</p>
      </form>}
      {error && <p className="cc-notice cc-notice--error" role="alert">{error}</p>}
    </div>
    {!open && <button type="button" className="cc-button cc-button--secondary" onClick={() => setOpen(true)}>
      {account ? 'Update password' : 'Connect'}</button>}
  </li>;
}

// The NBA season is named by its ending year and rolls over on July 1, as on the server.
const currentSeason = () => { const now = new Date(); return now.getUTCFullYear() + (now.getUTCMonth() >= 6 ? 1 : 0); };

function EspnAccount({ account, openOnLoad, onConnected }) {
  const [open, setOpen] = useState(openOnLoad && !account);
  const [mode, setMode] = useState('login');
  const [fields, setFields] = useState({ login: '', password: '', league_id: '', season: String(currentSeason()), espn_s2: '', swid: '', token: '' });
  const [automation, setAutomation] = useState(true);
  const [leagues, setLeagues] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const row = useRef(null);
  useEffect(() => { if (openOnLoad) row.current?.scrollIntoView?.(); }, [openOnLoad]);
  const set = (name) => (event) => setFields((current) => ({ ...current, [name]: event.target.value }));
  // Secrets leave state as soon as a request ends; the password stays only while a league is being chosen.
  const forget = (keepPassword) => setFields((current) => ({ ...current, password: keepPassword ? current.password : '', espn_s2: '', token: '' }));
  const close = () => { setOpen(false); setMode('login'); setLeagues(null); setError(''); forget(false); };
  const send = async (path, body) => {
    setBusy(true); setError('');
    let choosing = false;
    try {
      // A token claim changes only the owner, so it carries no automation choice.
      const result = await accountRequest(path, { method: 'POST', body: mode === 'token' ? body : { ...body, enable_automation: automation } });
      if (result.status === 'league_selection_required') {
        choosing = true;
        setLeagues(result.leagues); setFields((current) => ({ ...current, league_id: String(result.leagues[0].league_id), season: String(result.season) }));
        return;
      }
      onConnected(result.account);
      setFields((current) => ({ ...current, login: '', swid: '', league_id: '' }));
      close();
    } catch (err) { setError(err.message); setLeagues(null); } finally { setBusy(false); forget(choosing); }
  };
  const submit = (event) => {
    event.preventDefault();
    if (mode === 'token') {
      send('/linked-accounts/espn/token', { token: fields.token.trim() });
    } else if (mode === 'cookies') {
      send('/linked-accounts/espn/cookies', { league_id: Number(fields.league_id), season: Number(fields.season),
        espn_s2: fields.espn_s2.trim(), swid: fields.swid.trim() });
    } else {
      send('/linked-accounts/espn', { login: fields.login.trim(), password: fields.password,
        ...(leagues ? { league_id: Number(fields.league_id), season: Number(fields.season) } : {}) });
    }
  };
  const ready = mode === 'token' ? fields.token.trim()
    : mode === 'cookies' ? fields.league_id && fields.season && fields.espn_s2.trim() && fields.swid.trim()
      : fields.login.trim() && fields.password;
  const switchMode = (next) => { setMode(next); setLeagues(null); setError(''); forget(false); };
  const MODES = { login: 'Sign in with email instead', cookies: 'Use cookies instead', token: 'Use a cce_ token from earlier setup' };
  return <li className="cc-account-connection" id="espn" ref={row}>
    <div>
      <strong>ESPN</strong>
      <p className="cc-account-muted">{account ? `Connected · League ${account.league_id}, ${account.season} season` : 'Not connected'}</p>
      {open && <form className="cc-account-login" onSubmit={submit}>
        {mode === 'login' ? <>
          <input className="cc-input" type="email" aria-label="ESPN email" placeholder="ESPN email" autoComplete="username"
            required maxLength={200} disabled={!!leagues} value={fields.login} onChange={set('login')} />
          <input className="cc-input" type="password" aria-label="ESPN password" placeholder="ESPN password" autoComplete="current-password"
            required maxLength={200} disabled={!!leagues} value={fields.password} onChange={set('password')} />
          {leagues && <label className="cc-account-field">Which league?
            <select className="cc-input" value={fields.league_id} onChange={set('league_id')}>
              {leagues.map((league) => <option key={league.league_id} value={league.league_id}>
                {league.name || `League ${league.league_id}`}{league.team_name ? ` · ${league.team_name}` : ''}</option>)}
            </select></label>}
        </> : mode === 'token' ? <>
          <input className="cc-input" type="password" aria-label="cce_ token" placeholder="cce_ token" autoComplete="off"
            required maxLength={100} value={fields.token} onChange={set('token')} />
        </> : <>
          <input className="cc-input" inputMode="numeric" pattern="[0-9]+" aria-label="League ID" placeholder="League ID"
            required value={fields.league_id} onChange={set('league_id')} />
          <input className="cc-input" inputMode="numeric" pattern="[0-9]{4}" aria-label="Season (ending year)" placeholder="Season (ending year)"
            required value={fields.season} onChange={set('season')} />
          <input className="cc-input" type="password" aria-label="espn_s2 cookie" placeholder="espn_s2 cookie" autoComplete="off"
            required maxLength={2000} value={fields.espn_s2} onChange={set('espn_s2')} />
          <input className="cc-input" aria-label="SWID cookie" placeholder="SWID cookie" autoComplete="off" spellCheck={false}
            required maxLength={64} value={fields.swid} onChange={set('swid')} />
        </>}
        {mode !== 'token' && <label className="cc-account-check"><input type="checkbox" checked={automation} onChange={(event) => setAutomation(event.target.checked)} />
          Set my lineup automatically each day</label>}
        <div className="cc-account-confirm">
          <button type="submit" className="cc-button cc-button--primary" disabled={busy || !ready}>
            {busy ? 'Checking with ESPN…' : leagues ? 'Connect this league' : account ? 'Save' : 'Connect ESPN'}</button>
          <button type="button" className="cc-button cc-button--ghost" disabled={busy} onClick={close}>Cancel</button>
        </div>
        <p className="cc-account-muted">{mode === 'login'
          ? 'Your password is used once to sign in and is not stored. The session cookies are stored encrypted.'
          : mode === 'token'
            ? 'For a team set up before this page: claim it once with its cce_ token, then refresh its cookies here. Never paste the token into an agent chat.'
            : 'Copy espn_s2 and SWID from espn.com in a signed-in browser. Stored encrypted.'}</p>
        <div className="cc-account-confirm">{Object.entries(MODES).filter(([key]) => key !== mode).map(([key, label]) =>
          <button key={key} type="button" className="cc-button cc-button--ghost" disabled={busy} onClick={() => switchMode(key)}>{label}</button>)}</div>
      </form>}
      {error && <p className="cc-notice cc-notice--error" role="alert">{error}</p>}
    </div>
    {!open && <button type="button" className="cc-button cc-button--secondary" onClick={() => setOpen(true)}>
      {account ? 'Update sign-in' : 'Connect'}</button>}
  </li>;
}

function PartifulAccount({ account, openOnLoad, onConnected }) {
  const [open, setOpen] = useState(openOnLoad && !account);
  const [phone, setPhone] = useState('');
  const [sentTo, setSentTo] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const row = useRef(null);
  useEffect(() => { if (openOnLoad) row.current?.scrollIntoView?.(); }, [openOnLoad]);
  const close = () => { setOpen(false); setSentTo(''); setCode(''); setError(''); };
  const sendCode = async (event) => {
    event?.preventDefault();
    setBusy(true); setError('');
    try {
      const result = await accountRequest('/linked-accounts/partiful/code', { method: 'POST', body: { phone: phone.trim() } });
      setSentTo(result.phone); setCode('');
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };
  const verify = async (event) => {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      const result = await accountRequest('/linked-accounts/partiful', { method: 'POST', body: { phone: sentTo, code: code.trim() } });
      onConnected(result.account);
      setPhone(''); close();
    } catch (err) { setError(err.message); } finally { setBusy(false); setCode(''); }
  };
  return <li className="cc-account-connection" id="partiful" ref={row}>
    <div>
      <strong>Partiful</strong>
      <p className="cc-account-muted">{account ? 'Connected' : 'Not connected'}</p>
      {open && !sentTo && <form className="cc-account-login" onSubmit={sendCode}>
        <input className="cc-input" type="tel" aria-label="Partiful phone number" placeholder="Partiful phone number" autoComplete="tel"
          required maxLength={32} value={phone} onChange={(event) => setPhone(event.target.value)} />
        <div className="cc-account-confirm">
          <button type="submit" className="cc-button cc-button--primary" disabled={busy || !phone.trim()}>{busy ? 'Sending…' : 'Text me a code'}</button>
          <button type="button" className="cc-button cc-button--ghost" disabled={busy} onClick={close}>Cancel</button>
        </div>
        <p className="cc-account-muted">Partiful texts a sign-in code to this number.</p>
      </form>}
      {open && sentTo && <form className="cc-account-login" onSubmit={verify}>
        <p className="cc-account-muted">Code sent to {sentTo}.</p>
        <input className="cc-input" inputMode="numeric" aria-label="Code from Partiful" placeholder="Code from Partiful" autoComplete="one-time-code"
          required maxLength={10} value={code} onChange={(event) => setCode(event.target.value)} />
        <div className="cc-account-confirm">
          <button type="submit" className="cc-button cc-button--primary" disabled={busy || !code.trim()}>
            {busy ? 'Checking with Partiful…' : account ? 'Save' : 'Connect Partiful'}</button>
          <button type="button" className="cc-button cc-button--ghost" disabled={busy} onClick={() => { setSentTo(''); setCode(''); setError(''); }}>Change number</button>
          <button type="button" className="cc-button cc-button--ghost" disabled={busy} onClick={() => sendCode()}>Send again</button>
        </div>
        <p className="cc-account-muted">The sign-in is stored encrypted and used only for your Partiful requests.</p>
      </form>}
      {error && <p className="cc-notice cc-notice--error" role="alert">{error}</p>}
    </div>
    {!open && <button type="button" className="cc-button cc-button--secondary" onClick={() => setOpen(true)}>
      {account ? 'Sign in again' : 'Connect'}</button>}
  </li>;
}

function isSafeSpotifyAuthorizeUrl(raw) {
  try {
    const parsed = new URL(raw, window.location.origin);
    if (parsed.protocol === 'https:' && parsed.hostname === 'accounts.spotify.com') return true;
    return parsed.origin === window.location.origin
      || (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'));
  } catch {
    return false;
  }
}

function SpotifyAccount({ account, openOnLoad, oauthStatus, onDisconnected, navigate }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState(
    oauthStatus === 'error' ? 'Spotify sign-in did not finish. Try connecting again.' : ''
  );
  const row = useRef(null);
  useEffect(() => { if (openOnLoad) row.current?.scrollIntoView?.(); }, [openOnLoad]);

  const connect = async () => {
    setBusy('connect'); setError('');
    try {
      const result = await accountRequest('/linked-accounts/spotify', { method: 'POST', body: {}, credentials: 'include' });
      if (!result?.authorize_url || !isSafeSpotifyAuthorizeUrl(result.authorize_url)) {
        throw new Error('Spotify sign-in URL was invalid.');
      }
      navigate(result.authorize_url);
    } catch (err) {
      setError(err.message);
      setBusy('');
    }
  };

  const disconnect = async () => {
    setBusy('disconnect'); setError('');
    try {
      await accountRequest('/linked-accounts/spotify', { method: 'DELETE' });
      setConfirming(false);
      onDisconnected();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  };

  return <li className="cc-account-connection" id="spotify" ref={row}>
    <div>
      <strong>Spotify</strong>
      <p className="cc-account-muted">
        {account ? (account.spotify_user_id ? `Connected · ${account.spotify_user_id}` : 'Connected') : 'Not connected'}
      </p>
      {oauthStatus === 'connected' && account && <p role="status" className="cc-account-muted">Spotify connected.</p>}
      {error && <p className="cc-notice cc-notice--error" role="alert">{error}</p>}
    </div>
    {confirming ? <div className="cc-account-confirm" role="group" aria-label="Disconnect Spotify?">
      <button type="button" className="cc-button cc-button--destructive" data-agent-confirm disabled={busy !== ''} onClick={disconnect}>
        {busy === 'disconnect' ? 'Disconnecting…' : 'Disconnect Spotify'}</button>
      <button type="button" className="cc-button cc-button--ghost" disabled={busy !== ''} onClick={() => setConfirming(false)}>Cancel</button>
    </div> : <div className="cc-account-confirm">
      <button type="button" className="cc-button cc-button--secondary" disabled={busy !== ''} onClick={connect}>
        {busy === 'connect' ? 'Opening Spotify…' : account ? 'Reconnect' : 'Connect'}</button>
      {account && <button type="button" className="cc-button cc-button--ghost" disabled={busy !== ''} onClick={() => setConfirming(true)}>Disconnect</button>}
    </div>}
  </li>;
}

function LinkedAccounts({ hash, search, navigate }) {
  const [linked, setLinked] = useState(null);
  const [error, setError] = useState('');
  const oauthStatus = new URLSearchParams(search || '').get('spotify');
  const load = useCallback(async () => {
    setError('');
    try { setLinked(await accountRequest('/linked-accounts')); } catch (err) { setError(err.message); }
  }, []);
  useEffect(() => { load(); }, [load]);

  return <section aria-labelledby="linked-heading" id="linked-accounts" className="cc-account-section">
    <h2 id="linked-heading">Linked accounts</h2>
    <p>Agents use these through your Cozy Commons connection. Enter passwords here, never in an agent chat.</p>
    {error && <p className="cc-notice cc-notice--error" role="alert">{error} <button type="button" className="cc-button cc-button--ghost" onClick={load}>Retry</button></p>}
    {linked === null ? !error && <p role="status" className="cc-account-muted">Loading linked accounts…</p>
      : <ul className="cc-account-connections">
        {PASSWORD_SERVICES.map((service) => <PasswordAccount key={service.id} service={service} account={linked[service.id]}
          openOnLoad={hash === `#${service.id}`}
          onConnected={(account) => setLinked((current) => ({ ...current, [service.id]: account }))} />)}
        <EspnAccount account={linked.espn} openOnLoad={hash === '#espn'}
          onConnected={(account) => setLinked((current) => ({ ...current, espn: account }))} />
        <PartifulAccount account={linked.partiful} openOnLoad={hash === '#partiful'}
          onConnected={(account) => setLinked((current) => ({ ...current, partiful: account }))} />
        <SpotifyAccount account={linked.spotify} openOnLoad={hash === '#spotify'} oauthStatus={oauthStatus}
          navigate={navigate}
          onDisconnected={() => setLinked((current) => ({ ...current, spotify: null }))} />
      </ul>}
  </section>;
}

const isArcade = (path) => /^\/arcade(?:[/?#]|$)/.test(path || '');

function appName(path) {
  if (isArcade(path)) return 'Cozy Arcade';
  if (path === '/') return 'Cozy Commons';
  const root = `/${path.split(/[/?#]/)[1]}`;
  return PROJECT_SHELVES.flatMap((shelf) => shelf.projects).find((project) => project.href === root)?.name || 'where you were';
}

function SignedInAs({ profile, onSwitch }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (action, failure) => {
    setBusy(true); setError('');
    try { await action(); } catch (err) { setError(err?.message || failure); }
    setBusy(false);
  };
  return <section aria-label="Signed in" className="cc-account-section cc-account-session">
    <p>Signed in as <strong>{profile.email || profile.display_name}</strong></p>
    <p>Commons user ID: <code>{profile.user_id}</code></p>
    <p><a href="https://apps.cozycommons.dev/manage">Manage Cozy Apps you own</a></p>
    <div className="cc-account-confirm">
      <button type="button" className="cc-button cc-button--secondary" disabled={busy} onClick={() => run(onSwitch, 'Could not start sign-in.')}>Switch account</button>
      <button type="button" className="cc-button cc-button--ghost" disabled={busy} onClick={() => run(signOutOfCommons, 'Could not sign out.')}>Sign out</button>
    </div>
    {error && <p className="cc-notice cc-notice--error" role="alert">{error}</p>}
  </section>;
}

const defaultNavigate = (url) => window.location.assign(url);

export default function Account({ navigate = defaultNavigate } = {}) {
  const { status, profile } = useCommonsIdentity();
  const { hash, search } = useLocation();
  const [error, setError] = useState('');
  const scrolled = useRef('');
  const redirected = useRef(false);
  const cliCode = hash.startsWith('#cli-approve?') ? new URLSearchParams(hash.split('?')[1]).get('code') : null;
  const explicitReturn = cliCode ? null : safeReturnTo(new URLSearchParams(search).get('next'));
  const returnTo = cliCode ? null : explicitReturn || returnToFromReferrer();
  useEffect(() => {
    if (status !== 'signed-in' || explicitReturn || (hash && !cliCode)) return;
    let pending;
    try {
      pending = sessionStorage.getItem('cli-approval');
      sessionStorage.removeItem('cli-approval');
    } catch { return; }
    if (!hash && /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(pending)) {
      navigate('/account#cli-approve?code=' + pending);
    }
  }, [status, hash, cliCode, explicitReturn, navigate]);
  useEffect(() => {
    document.body.classList.add('commons-theme', 'cc-account-body');
    const previous = document.title;
    document.title = 'Account · Cozy Commons';
    return () => { document.body.classList.remove('commons-theme', 'cc-account-body'); document.title = previous; };
  }, []);
  useEffect(() => {
    if (status !== 'signed-in' || !explicitReturn || redirected.current) return;
    redirected.current = true;
    navigate(explicitReturn);
  }, [status, explicitReturn, navigate]);
  useEffect(() => {
    if (status !== 'signed-in' || !hash || scrolled.current === hash) return;
    scrolled.current = hash;
    document.getElementById(hash.slice(1).split('?')[0])?.scrollIntoView?.();
  }, [status, hash]);
  const startSignIn = () => {
    if (cliCode) {
      try { sessionStorage.setItem('cli-approval', cliCode); } catch { /* The original approval link still works. */ }
    }
    return signInToCommons(returnTo);
  };
  const signIn = async () => {
    setError('');
    try { await startSignIn(); } catch (err) { setError(err?.message || 'Could not start sign-in.'); }
  };

  return <div className="cc-page cc-account-page">
    <SiteHeader product="Account" to="/account" returnTo={returnTo} onSignIn={startSignIn} />
    <main id="account-main">
      {returnTo && <p className="cc-account-back"><a href={returnTo}>← Back to {appName(returnTo)}</a></p>}
      <h1>{status === 'signed-out' ? 'Sign in to Cozy Commons' : 'Your account'}</h1>
      {status === 'loading' ? <p role="status" className="cc-account-muted">Loading…</p>
        : status === 'signed-out' ? <section className="cc-account-section">
          <p>{isArcade(returnTo)
            ? 'One account covers every arcade game: rooms, saves, run history and your Cozy Fridge.'
            : 'One account covers every project: your profile, linked accounts, connected agents and Cozy Fridge.'}</p>
          <button type="button" className="cc-button cc-button--primary" onClick={signIn}>Continue with Google</button>
          <p className="cc-account-muted">Google asks which account to use{returnTo ? `, then you go back to ${appName(returnTo)}` : ''}.</p>
          <p className="cc-account-muted">Just want to play? <Link to="/arcade">Play Arcade as a guest</Link>.</p>
          {error && <p className="cc-notice cc-notice--error" role="alert">{error}</p>}
        </section>
          : <React.Fragment key={profile.user_id}><SignedInAs profile={profile} onSwitch={startSignIn} /><Profile profile={profile} /><CliAuth code={cliCode} /><Agents /><LinkedAccounts hash={hash} search={search} navigate={navigate} /><Fridge search={search} /></React.Fragment>}
    </main>
  </div>;
}
