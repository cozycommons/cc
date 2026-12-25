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
import {webBundleHash} from './playerOrigin.js';
import {rememberGame} from './recentGames.js';
import {applyPatch} from './romPatch.js';
import {ago} from './RunHistory';
import SaveCarryOver from './SaveCarryOver.jsx';
import SaveBoxes from './SaveBoxes.jsx';
import {useArcadeSession} from './useArcadeSession.js';
import './arcade.css';
import './arcade-profile.css';
import './arcade-saves.css';

const PLAYER = 'handheld';
const DS = 'Nintendo DS';
const MAX_SAVE_BYTES = 1024 * 1024;
const MAX_DS_SAVE_BYTES = 8 * 1024 * 1024 + 1024;
const MAX_GAME_BYTES = 32 * 1024 * 1024;
const MAX_GAMES = 10;
const PART_BYTES = 2 * 1024 * 1024;
const PART_TRIES = 4;
const when = iso => ago(Date.parse(iso) / 1000, Date.now());
const exact = iso => new Date(iso).toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'});

function played(milliseconds) {
  const minutes = Math.floor(milliseconds / 60000);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function useArcadeRequest(supabase) {
  const api = `${getUrl().replace(/\/+$/, '')}/arcade`;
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
    throw Object.assign(new Error(typeof detail === 'string' ? detail : 'That did not work. Try again.'), {refused: response.status < 500});
  }, [api, supabase]);
}

const LARGER = 'A larger Nintendo DS game has to come from your own Cozy Fridge, in a library named roms.';
const stem = name => name.replace(/\.[^.]*$/, '');

async function sendGame(request, name, game, onProgress) {
  const upload = crypto.randomUUID();
  for (let offset = 0; offset < game.length; offset += PART_BYTES) {
    const body = game.subarray(offset, offset + PART_BYTES);
    for (let tries = 1; ; tries += 1) {
      try {
        await request(`/uploads/${upload}?offset=${offset}`, {method: 'PUT', body});
        break;
      } catch (error) {
        if (error.refused || tries === PART_TRIES) throw error;
        await new Promise(resolve => {setTimeout(resolve, tries * 1000);});
      }
    }
    onProgress(Math.min(1, (offset + body.length) / game.length));
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', game));
  const sha256 = [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return (await request('/games', {method: 'POST', json: {upload_id: upload, name, sha256}})).json();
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
    {web: 'Uploaded here', play: 'Played in the browser'}[save.source]].filter(Boolean).join(', ') || `${Math.ceil(save.bytes / 1024)} KB`;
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
      <SaveBoxes {...{game, save, request, time}} />
    </span>
    {error && <p role="alert">{error}</p>}
  </li>;
}

function History({game, games, canPlay, request, reload}) {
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
      if (file.size > (game.platform === DS ? MAX_DS_SAVE_BYTES : MAX_SAVE_BYTES)) throw new Error('That file is too large to be a game save.');
      const {current} = await (await request(`/games/${game.id}/saves`, {method: 'POST', body: file})).json();
      await changed();
      setNotice(current ? 'Uploaded. Your devices load it next.' : 'That save is in your history, but it is not newer than your current one. Choose Use this save to switch to it.');
    });
  };
  return <div className="saves-history">
    {game.held > 0 && <p className="saves-notice">A save on hold is empty, or was not played on from your current one. Your devices keep loading the current save until you choose. If your vault fills up, saves that are not current can be dropped, also ones on hold.</p>}
    {saves?.length > 0 && <ol>{saves.map(save => <SaveRow key={save.id} {...{game, save, request}} onChange={changed} />)}</ol>}
    {more && <Button size="sm" variant="outline" disabled={busy} onClick={older}>Show older saves</Button>}
    {saves?.length === 0 && <p>No saves yet. {canPlay ? 'Play it here, push' : 'Push'} from Manic EMU, or upload a .sav file.</p>}
    {!saves && !error && <p role="status">Loading saves…</p>}
    {error && <p role="alert">{error}</p>}
    <Field className="saves-upload">
      <FieldLabel>Upload a .sav file</FieldLabel>
      <Input type="file" disabled={busy} onChange={upload} />
    </Field>
    <SaveCarryOver {...{game, games, request}} onCopied={changed} />
    <p role="status" aria-live="polite">{notice}</p>
    {game.uploaded && <RemoveGame {...{game, request, reload}} />}
  </div>;
}

function RemoveGame({game, request, reload}) {
  const [asking, setAsking] = useState(false);
  const {busy, error, run} = useAction();
  const remove = () => run(async () => {await request(`/games/${game.id}/rom`, {method: 'DELETE'}); await reload();});
  return <div className="saves-actions" data-agent-confirm={asking || undefined}>
    {asking ? <>
      <span>Remove the game file from Cozy Commons? Your saves stay.</span>
      <Button size="sm" variant="outline" disabled={busy} onClick={remove}>Remove game file</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => setAsking(false)}>Keep it</Button>
    </> : <Button size="sm" variant="outline" aria-label={`Remove the game file for ${game.name}`} onClick={() => setAsking(true)}>Remove game file</Button>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

function AddGame({count, canPlay, games, request, reload}) {
  const [files, setFiles] = useState({});
  const [round, setRound] = useState(0);
  const [progress, setProgress] = useState(null);
  const [notice, setNotice] = useState('');
  const [addedId, setAddedId] = useState(null);
  const {busy, error, run} = useAction();
  const choose = key => event => {setNotice(''); setAddedId(null); setFiles({...files, [key]: event.target.files[0]});};
  const add = event => {
    event.preventDefault();
    setNotice('');
    setAddedId(null);
    run(async () => {
      try {
        const extension = files.game.name.match(/\.(gba|gbc|gb|nds)$/i)?.[0].toLowerCase();
        if (!extension) throw new Error('Choose a .gba, .gbc, .gb or .nds file. Unzip it first if it is in a zip file.');
        if (files.game.size > MAX_GAME_BYTES || files.patch?.size > MAX_GAME_BYTES) throw new Error(`Games added here can be up to 32 MB. ${LARGER}`);
        let game = new Uint8Array(await files.game.arrayBuffer());
        let checked = true;
        if (files.patch) ({game, checked} = applyPatch(game, new Uint8Array(await files.patch.arrayBuffer())));
        const name = stem((files.patch || files.game).name);
        setProgress(0);
        const created = await sendGame(request, name + extension, game, setProgress);
        await reload();
        setAddedId(created?.id ?? null);
        setNotice(`${name} is ready to ${canPlay ? 'play here or ' : ''}download in Manic EMU.${checked ? '' : ' An .ips patch cannot be checked, so make sure the game starts.'}`);
        setFiles({});
        setRound(round + 1);
      } finally {setProgress(null);}
    });
  };
  const addedGame = addedId ? games.find(item => item.id === addedId) : null;
  return <section aria-labelledby="saves-add">
    <h2 id="saves-add">Add a game</h2>
    <p>Choose a game you dumped from your own cartridge. If it needs a patch, add that too and it is applied on this device. Only you can download it.</p>
    <p>Games added here can be up to 32 MB. {LARGER}{canPlay && ' You can also open one from this device in the Game Boy & DS player, and it stays on this device.'}</p>
    {count >= MAX_GAMES ? <p>You have {MAX_GAMES} games here, which is the most. Remove a game file to add another.</p> : <form key={round} onSubmit={add}>
      <Field>
        <FieldLabel>Game file (.gba, .gbc, .gb or .nds)</FieldLabel>
        <Input type="file" disabled={busy} onChange={choose('game')} />
      </Field>
      <Field>
        <FieldLabel>Patch, if it needs one (.ups, .bps or .ips)</FieldLabel>
        <Input type="file" disabled={busy} onChange={choose('patch')} />
      </Field>
      <Button type="submit" variant="outline" disabled={busy || !files.game}>{busy ? 'Adding…' : 'Add game'}</Button>
    </form>}
    {progress !== null && <label className="saves-progress">Uploading. Keep this page open.<progress max={1} value={progress} /></label>}
    <p role="status" aria-live="polite">{notice}</p>
    {addedGame && !addedGame.saved_at && <SaveCarryOver key={addedGame.id} game={addedGame} games={games} request={request} defaultOpen
      onDismiss={() => setAddedId(null)} onCopied={async message => {setAddedId(null); setNotice(message); await reload();}} />}
    {error && <p role="alert">{error}</p>}
  </section>;
}

function Game({game, games, play, request, reload}) {
  const [open, setOpen] = useState(false);
  const {busy, error, run} = useAction();
  return <li className="saves-game">
    <div>
      <h3>{game.name}</h3>
      <p>{[game.platform, game.saved_at ? `Saved ${when(game.saved_at).toLowerCase()}` : 'No saves yet',
        game.play_ms >= 60000 && `${played(game.play_ms)} on your devices`, !game.available && 'Game file removed'].filter(Boolean).join(' · ')}</p>
    </div>
    {game.held > 0 && <Badge>{game.held} on hold</Badge>}
    <span className="saves-actions">
      {play && game.available && <Button size="sm" className="saves-play" disabled={busy} aria-label={`Play ${game.name}`} onClick={() => run(() => play(game))}>{busy ? 'Opening…' : 'Play'}</Button>}
      <Button size="sm" variant="outline" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} saves for ${game.name}`} onClick={() => setOpen(!open)}>{open ? 'Hide saves' : 'Show saves'}</Button>
    </span>
    {error && <p role="alert">{error}</p>}
    {!open && !game.saved_at && <SaveCarryOver {...{game, games, request}} onCopied={reload} />}
    {open && <History {...{game, games, request, reload}} canPlay={Boolean(play && game.available)} />}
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
    <span><b>{device.label}</b> Added {exact(device.created_at)}. {device.last_used_at ? `Last used ${when(device.last_used_at).toLowerCase()}` : 'Not used yet'}</span>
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

function Saves({vault, play, request, reload}) {
  return <>
    <section aria-labelledby="saves-games">
      <h2 id="saves-games">Your saves</h2>
      {!vault.fridge && <p role="alert">Cozy Fridge is not answering, so new games may be missing. Your saves are still here.</p>}
      {vault.games.length > 0 ? <ul className="saves-games">{vault.games.map(game => <Game key={game.id} {...{game, play, request, reload}} games={vault.games} />)}</ul>
        : <div className="saves-empty">
          <p>No games yet. Add one below, then connect your phone. Games in a Cozy Fridge library named roms show up here too.</p>
        </div>}
    </section>
    <AddGame count={vault.games.filter(game => game.uploaded).length} canPlay={Boolean(play)} games={vault.games} {...{request, reload}} />
    <Devices devices={vault.devices} {...{request, reload}} />
  </>;
}

export default function ArcadeSaves() {
  const {supabase} = useSupabase();
  const session = useArcadeSession(supabase);
  const arcade = useArcadeRequest(supabase);
  const request = useCallback((path, options) => arcade(`/vault${path}`, options), [arcade]);
  const [theme, setTheme] = useState(savedArcadeTheme);
  const [vault, setVault] = useState(null);
  const [installed, setInstalled] = useState(false);
  const {error, run} = useAction();
  const userId = session?.user?.id;
  usePageTitle('Your saves');

  const reload = useCallback(async () => setVault(await (await request('')).json()), [request]);
  useEffect(() => {
    setVault(null);
    if (userId) run(reload);
  }, [userId, run, reload]);
  useEffect(() => {
    setInstalled(false);
    if (!userId) return undefined;
    let live = true;
    arcade('/package').then(reply => reply.json())
      .then(({games = []}) => {if (live) setInstalled(games.some(game => game.id === PLAYER && game.kind === 'web_bundle'));}).catch(() => {});
    return () => {live = false;};
  }, [userId, arcade]);
  const play = useCallback(async game => {
    const launch = await (await arcade('/sessions', {method: 'POST', json: {game: PLAYER}})).json();
    rememberGame(PLAYER);
    window.location.assign(`${launch.launch_url}#${webBundleHash(launch, game.id)}`);
  }, [arcade]);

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
        {session === null ? <SignInGate title="Sign in to see your saves">Saves from your phone and browser are stored in your Cozy Commons account.</SignInGate>
          : vault ? <Saves {...{vault, request, reload}} play={installed ? play : null} />
            : error ? <div className="profile-empty"><p role="alert">{error}</p><Button variant="outline" onClick={() => run(reload)}>Try again</Button></div>
              : <p className="profile-loading" role="status">Loading your saves…</p>}
      </div>
    </div>
  </main>;
}
