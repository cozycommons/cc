import React, {useCallback, useEffect, useState} from 'react';
import {Link} from 'react-router-dom';
import {Moon, Sun} from 'lucide-react';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {Field, FieldLabel} from '@/components/ui/field';
import {Input} from '@/components/ui/input';
import {getUrl} from '../api';
import {useSupabase} from '../contexts/SupabaseContext';
import ArcadeSubNav from './ArcadeSubNav';
import PortalLogo from './PortalLogo';
import {ArcadeAccount, SignInGate} from './ArcadeSignIn.jsx';
import {THEME_KEY, savedArcadeTheme} from './ArcadeSkeleton';
import {usePageTitle} from './codLobby.jsx';
import {ago} from './RunHistory';
import {useArcadeSession} from './useArcadeSession.js';
import './arcade.css';
import './arcade-profile.css';
import './arcade-saves.css';

const MAX_SAVE_BYTES = 1024 * 1024;
const when = iso => ago(Date.parse(iso) / 1000, Date.now());
const exact = iso => new Date(iso).toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'});

function played(milliseconds) {
  const minutes = Math.floor(milliseconds / 60000);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function useVaultRequest(supabase) {
  const api = `${getUrl().replace(/\/+$/, '')}/arcade/vault`;
  return useCallback(async (path, {method = 'GET', json, body} = {}) => {
    const {data} = await supabase.auth.getSession();
    if (!data?.session?.access_token) throw new Error('Sign in with Cozy Commons to see your saves.');
    const response = await fetch(api + path, {
      method,
      headers: {
        Authorization: `Bearer ${data.session.access_token}`,
        ...(json && {'Content-Type': 'application/json'}),
        ...(body && {'Content-Type': 'application/octet-stream'}),
      },
      body: json ? JSON.stringify(json) : body,
    });
    if (response.ok) return response;
    const {detail} = await response.json().catch(() => ({}));
    throw new Error(typeof detail === 'string' ? detail : 'That did not work. Try again.');
  }, [api, supabase]);
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = useCallback(async work => {
    setBusy(true);
    setError('');
    try {await work();} catch (failure) {setError(failure.message);} finally {setBusy(false);}
  }, []);
  return {busy, error, run};
}

function about(save) {
  const {trainer, play_seconds: seconds, blank} = save.info;
  if (blank) return 'Empty save';
  return [trainer && `Trainer ${trainer}`, seconds != null && `${played(seconds * 1000)} played`,
    save.source === 'web' && 'Uploaded here'].filter(Boolean).join(', ') || `${Math.ceil(save.bytes / 1024)} KB`;
}

function SaveRow({game, save, request, onChange}) {
  const {busy, error, run} = useAction();
  const path = `/games/${game.id}/saves/${save.id}`;
  const post = action => run(async () => {await request(`${path}/${action}`, {method: 'POST'}); await onChange();});
  const download = () => run(async () => {
    const url = URL.createObjectURL(await (await request(`${path}/file`)).blob());
    Object.assign(document.createElement('a'), {href: url, download: `${game.name}.sav`}).click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });
  const time = exact(save.created_at);
  return <li data-held={save.held || undefined}>
    <span className="saves-when"><time dateTime={save.created_at}>{time}</time>
      {save.current && <Badge>Current</Badge>}{save.held && <Badge>On hold</Badge>}</span>
    <span className="saves-about">{about(save)}</span>
    <span className="saves-actions">
      {!save.current && <Button size="sm" variant="outline" disabled={busy} aria-label={`Use the save from ${time}`} onClick={() => post('use')}>Use this save</Button>}
      {save.held && <Button size="sm" variant="outline" disabled={busy} aria-label={`Ignore the save from ${time}`} onClick={() => post('dismiss')}>Ignore</Button>}
      <Button size="sm" variant="outline" disabled={busy} aria-label={`Download the save from ${time}`} onClick={download}>Download</Button>
    </span>
    {error && <p role="alert">{error}</p>}
  </li>;
}

function History({game, request, reload}) {
  const [saves, setSaves] = useState(null);
  const [more, setMore] = useState(false);
  const [notice, setNotice] = useState('');
  const {busy, error, run} = useAction();
  const load = useCallback(async () => {
    const page = await (await request(`/games/${game.id}/saves`)).json();
    setSaves(page.saves);
    setMore(page.more);
  }, [request, game.id]);
  const older = () => run(async () => {
    const page = await (await request(`/games/${game.id}/saves?before=${saves.at(-1).id}`)).json();
    setSaves([...saves, ...page.saves]);
    setMore(page.more);
  });
  useEffect(() => {run(load);}, [run, load, game.saved_at, game.held]);
  const changed = async () => {await load(); await reload();};
  const upload = event => {
    const [file] = event.target.files;
    event.target.value = '';
    if (!file) return;
    setNotice('');
    run(async () => {
      if (file.size > MAX_SAVE_BYTES) throw new Error('That file is too large to be a game save.');
      const {current} = await (await request(`/games/${game.id}/saves`, {method: 'POST', body: file})).json();
      await changed();
      setNotice(current ? 'Uploaded. Your devices load it next.' : 'That save is kept, but it is not newer than your current one. Choose Use this save to switch to it.');
    });
  };
  return <div className="saves-history">
    {game.held > 0 && <p className="saves-notice">A save on hold is empty, or was not played on from your current one. Your devices keep loading the current save until you choose.</p>}
    {saves?.length > 0 && <ol>{saves.map(save => <SaveRow key={save.id} {...{game, save, request}} onChange={changed} />)}</ol>}
    {more && <Button size="sm" variant="outline" disabled={busy} onClick={older}>Show older saves</Button>}
    {saves?.length === 0 && <p>No saves yet. Push from Manic EMU, or upload a .sav file.</p>}
    {!saves && !error && <p role="status">Loading saves…</p>}
    {error && <p role="alert">{error}</p>}
    <Field className="saves-upload">
      <FieldLabel>Upload a .sav file</FieldLabel>
      <Input type="file" accept=".sav,.srm" disabled={busy} onChange={upload} />
    </Field>
    <p role="status" aria-live="polite">{notice}</p>
  </div>;
}

function Game({game, request, reload}) {
  const [open, setOpen] = useState(false);
  return <li className="saves-game">
    <div>
      <h3>{game.name}</h3>
      <p>{[game.platform, game.saved_at ? `Saved ${when(game.saved_at).toLowerCase()}` : 'No saves yet',
        game.play_ms >= 60000 && `${played(game.play_ms)} on your devices`, !game.in_fridge && 'ROM not in your Fridge'].filter(Boolean).join(' · ')}</p>
    </div>
    {game.held > 0 && <Badge>{game.held} on hold</Badge>}
    <Button size="sm" variant="outline" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} saves for ${game.name}`} onClick={() => setOpen(!open)}>{open ? 'Hide saves' : 'Show saves'}</Button>
    {open && <History {...{game, request, reload}} />}
  </li>;
}

function CopyRow({label, value, secret}) {
  const [copied, setCopied] = useState(false);
  const copy = () => navigator.clipboard.writeText(value).then(() => setCopied(true)).catch(() => setCopied(false));
  return <div className="saves-copy">
    <dt>{label}</dt>
    <dd><code data-agent-secret={secret || undefined}>{value}</code>
      <Button size="sm" variant="outline" aria-label={`Copy ${label.toLowerCase()}`} onClick={copy}>{copied ? 'Copied' : 'Copy'}</Button></dd>
  </div>;
}

function Device({device, request, reload}) {
  const [asking, setAsking] = useState(false);
  const {busy, error, run} = useAction();
  const remove = () => run(async () => {await request(`/devices/${device.id}`, {method: 'DELETE'}); await reload();});
  return <li>
    <span><b>{device.label}</b> {device.last_used_at ? `Last used ${when(device.last_used_at).toLowerCase()}` : 'Not used yet'}</span>
    {asking ? <span className="saves-actions" data-agent-confirm>
      <span>Stop {device.label} from syncing?</span>
      <Button size="sm" variant="outline" disabled={busy} onClick={remove}>Remove {device.label}</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => setAsking(false)}>Keep it</Button>
    </span> : <Button size="sm" variant="outline" aria-label={`Remove ${device.label}`} onClick={() => setAsking(true)}>Remove</Button>}
    {error && <p role="alert">{error}</p>}
  </li>;
}

function Devices({devices, request, reload}) {
  const [label, setLabel] = useState('');
  const [added, setAdded] = useState(null);
  const {busy, error, run} = useAction();
  const add = event => {
    event.preventDefault();
    run(async () => {
      setAdded(await (await request('/devices', {method: 'POST', json: {label: label.trim()}})).json());
      setLabel('');
      await reload();
    });
  };
  return <section aria-labelledby="saves-devices">
    <h2 id="saves-devices">Phones and tablets</h2>
    {devices.length > 0 && <ul className="saves-devices">{devices.map(device => <Device key={device.id} {...{device, request, reload}} />)}</ul>}
    {added ? <div className="saves-added">
      <p><b>Connect {added.label}.</b> In Manic EMU, add a RomM server and copy these in. The password is shown only once.</p>
      <dl>
        <CopyRow label="Server" value={`${getUrl().replace(/\/+$/, '')}/arcade/vault/romm`} />
        <CopyRow label="Username" value="cozy" />
        <CopyRow label="Password" value={added.token} secret />
      </dl>
      <p>Download your game from that server, and only that copy will sync. To sync, hold the server in Manic EMU and choose Push Changes to RomM or Pull Data from RomM. Manic EMU needs its Premium upgrade to use a RomM server.</p>
      <Button size="sm" variant="outline" onClick={() => setAdded(null)}>Done</Button>
    </div> : <form onSubmit={add}>
      <Field>
        <FieldLabel>Device name</FieldLabel>
        <Input value={label} maxLength={40} required placeholder="iPhone" autoComplete="off" onChange={event => setLabel(event.target.value)} />
      </Field>
      <Button type="submit" variant="outline" disabled={busy || !label.trim()}>Add device</Button>
    </form>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

function Saves({vault, request, reload}) {
  return <>
    <section aria-labelledby="saves-games">
      <h2 id="saves-games">Your saves</h2>
      {!vault.fridge && <p role="alert">Cozy Fridge is not answering, so new games may be missing. Your saves are still here.</p>}
      {vault.games.length > 0 ? <ul className="saves-games">{vault.games.map(game => <Game key={game.id} {...{game, request, reload}} />)}</ul>
        : <div className="saves-empty">
          <p>Put the games you dumped or patched in your own Cozy Fridge and they show up here. Use .gba, .gbc or .gb files in a library named roms:</p>
          <pre><code>fridge freeze ./my-games --ns arcade --name roms --class irreplaceable --publish --app arcade --label roms</code></pre>
        </div>}
    </section>
    <Devices devices={vault.devices} {...{request, reload}} />
  </>;
}

export default function ArcadeSaves() {
  const {supabase} = useSupabase();
  const session = useArcadeSession(supabase);
  const request = useVaultRequest(supabase);
  const [theme, setTheme] = useState(savedArcadeTheme);
  const [vault, setVault] = useState(null);
  const {error, run} = useAction();
  const userId = session?.user?.id;
  usePageTitle('Your saves');

  const reload = useCallback(async () => setVault(await (await request('')).json()), [request]);
  useEffect(() => {
    setVault(null);
    if (userId) run(reload);
  }, [userId, run, reload]);

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    try {localStorage.setItem(THEME_KEY, next);} catch {/* private window */}
  }

  return <main className="arcade" data-theme={theme} data-portal>
    <header className="arcade-bar">
      <a className="arcade-home" href="/">Cozy Commons</a>
      <h1><Link to="/arcade"><PortalLogo /></Link></h1>
      <button type="button" className="arcade-theme-toggle" aria-pressed={theme === 'light'} onClick={toggleTheme}>
        {theme === 'dark' ? <><Sun size={15} aria-hidden="true" />Light</> : <><Moon size={15} aria-hidden="true" />Dark</>}
      </button>
      <ArcadeAccount />
    </header>
    <div className="arcade-portal">
      <ArcadeSubNav active="saves" />
      <div className="arcade-profile arcade-saves">
        {session === null ? <SignInGate title="Sign in to see your saves">Every save from your phone is kept in your Cozy Commons account.</SignInGate>
          : vault ? <Saves {...{vault, request, reload}} />
            : error ? <div className="profile-empty"><p role="alert">{error}</p><Button variant="outline" onClick={() => run(reload)}>Try again</Button></div>
              : <p className="profile-loading" role="status">Loading your saves…</p>}
      </div>
    </div>
  </main>;
}
