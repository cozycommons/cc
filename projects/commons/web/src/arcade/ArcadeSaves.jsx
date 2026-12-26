import React, {useCallback, useEffect, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {ChevronDown, House, Moon, Search, Sun, X} from 'lucide-react';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {Collapsible, CollapsiblePanel, CollapsibleTrigger} from '@/components/ui/collapsible';
import {Field, FieldLabel} from '@/components/ui/field';
import {Input} from '@/components/ui/input';
import {registerPageAgent} from '@/components/ui/agent';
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
import SaveCarryOver from './SaveCarryOver.jsx';
import SaveBoxes from './SaveBoxes.jsx';
import {useArcadeSession} from './useArcadeSession.js';
import './arcade.css';
import './arcade-profile.css';
import './arcade-saves.css';

const PLAYER = 'handheld';
const playerOf = game => game.player || PLAYER;
const SEARCH_FROM = 6;
const DS = 'Nintendo DS';
const MAX_SAVE_BYTES = 1024 * 1024;
const MAX_DS_SAVE_BYTES = 8 * 1024 * 1024 + 1024;
const MAX_GAME_BYTES = 32 * 1024 * 1024;
const MAX_GAMES = 10;
const PART_BYTES = 2 * 1024 * 1024;
const PART_TRIES = 4;
const exact = iso => {
  const stamp = Date.parse(iso);
  if (!Number.isFinite(stamp)) return '';
  return new Date(stamp).toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'});
};

function localDayStart(timestamp) {
  const date = new Date(timestamp);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function relativeWhen(iso, now = Date.now()) {
  const stamp = Date.parse(iso);
  if (!Number.isFinite(stamp)) return '';
  const date = new Date(stamp);
  const nowDate = new Date(now);
  const diffMs = now - stamp;
  if (diffMs < -60_000) {
    return date.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: date.getFullYear() !== nowDate.getFullYear() ? 'numeric' : undefined,
    });
  }
  const elapsed = Math.max(0, diffMs / 1000);
  if (elapsed < 60) return 'Just now';
  if (elapsed < 3600) return `${Math.floor(elapsed / 60)} min ago`;
  const calDays = Math.round((localDayStart(now) - localDayStart(stamp)) / 86_400_000);
  if (calDays <= 0) {
    const hours = Math.max(1, Math.floor(elapsed / 3600));
    return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
  }
  if (calDays === 1) return 'Yesterday';
  if (calDays < 14) return `${calDays} days ago`;
  if (calDays < 60) {
    const weeks = Math.floor(calDays / 7);
    return weeks === 1 ? '1 week ago' : `${weeks} weeks ago`;
  }
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() !== nowDate.getFullYear() ? 'numeric' : undefined,
  });
}

export function inlineRelative(iso, now = Date.now()) {
  const label = relativeWhen(iso, now);
  if (!label) return '';
  if (label === 'Just now' || label === 'Yesterday') return label.toLowerCase();
  return label;
}

export function saveDate(iso, now = Date.now()) {
  const stamp = Date.parse(iso);
  if (!Number.isFinite(stamp)) return '';
  const date = new Date(stamp);
  const time = date.toLocaleTimeString(undefined, {timeStyle: 'short'});
  const days = Math.round((localDayStart(now) - localDayStart(stamp)) / 86_400_000);
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  const year = date.getFullYear() !== new Date(now).getFullYear() ? 'numeric' : undefined;
  return `${date.toLocaleDateString(undefined, {month: 'short', day: 'numeric', year})}, ${time}`;
}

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
    {web: 'Uploaded here', play: 'Played in the browser'}[save.source]].filter(Boolean).join(', ') || 'Synced from device';
}

function More({label, defaultOpen, children}) {
  return <Collapsible className="saves-more" defaultOpen={defaultOpen}>
    <CollapsibleTrigger className="saves-more-trigger">{label}<ChevronDown size={16} aria-hidden="true" /></CollapsibleTrigger>
    <CollapsiblePanel className="saves-more-panel" keepMounted>{children}</CollapsiblePanel>
  </Collapsible>;
}

function SaveRow({game, save, request, onChange, disabled, runMutation}) {
  const [confirming, setConfirming] = useState(null);
  const [more, setMore] = useState(false);
  const {busy, error, run} = useAction();
  const useTriggerRef = useRef(null);
  const dismissTriggerRef = useRef(null);
  const cancelRef = useRef(null);
  const restoreTrigger = useRef(null);
  const activeConfirm = (confirming === 'use' && !save.current) || (confirming === 'dismiss' && save.held)
    ? confirming
    : null;

  useEffect(() => {
    if (confirming && !activeConfirm) setConfirming(null);
  }, [confirming, activeConfirm]);

  useEffect(() => {
    if (activeConfirm) {
      cancelRef.current?.focus();
    } else if (restoreTrigger.current) {
      const target = restoreTrigger.current === 'dismiss' ? dismissTriggerRef.current : useTriggerRef.current;
      restoreTrigger.current = null;
      target?.focus();
    }
  }, [activeConfirm]);

  const locked = Boolean(disabled || busy);
  const path = `/games/${game.id}/saves/${save.id}`;
  const post = action => run(async () => {
    const work = async () => {
      await request(`${path}/${action}`, {method: 'POST'});
      setConfirming(null);
      await onChange();
    };
    if (runMutation) await runMutation(work);
    else await work();
  });
  const download = () => run(async () => {
    const url = URL.createObjectURL(await (await request(`${path}/file`)).blob());
    Object.assign(document.createElement('a'), {href: url, download: `${game.name}.${game.player ? 'json' : 'sav'}`}).click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });
  const time = exact(save.created_at);
  return <li data-held={save.held || undefined}>
    <span className="saves-when">
      <time dateTime={save.created_at} title={time || undefined}>{saveDate(save.created_at)}</time>
      {save.current && <Badge className="saves-badge-current">Current</Badge>}
      {save.held && <Badge>On hold</Badge>}
    </span>
    <span className="saves-about">{about(save)}</span>
    {activeConfirm ? (
      <span className="saves-confirm">
        <span>{activeConfirm === 'use' ? 'Switch to this save? The current one stays in the list.' : 'Ignore this held save?'}</span>
        <Button
          size="sm"
          variant="outline"
          className={activeConfirm === 'dismiss' ? 'saves-danger' : 'saves-play'}
          disabled={locked}
          data-agent-confirm={activeConfirm === 'use' ? 'Switch the current save to this version' : 'Ignore this held save'}
          aria-label={activeConfirm === 'use' ? `Confirm using the save from ${time}` : `Confirm ignoring the save from ${time}`}
          onClick={() => post(activeConfirm)}
        >
          {activeConfirm === 'use' ? 'Switch' : 'Ignore'}
        </Button>
        <Button ref={cancelRef} size="sm" variant="outline" disabled={locked} onClick={() => {
          restoreTrigger.current = activeConfirm;
          setConfirming(null);
        }}>Cancel</Button>
      </span>
    ) : (
      <span className="saves-actions">
        {!save.current && <Button ref={useTriggerRef} size="sm" variant="outline" disabled={locked} aria-label={`Use the save from ${time}`} onClick={() => setConfirming('use')}>Use this save</Button>}
        {save.held && <Button ref={dismissTriggerRef} size="sm" variant="outline" disabled={locked} aria-label={`Ignore the save from ${time}`} onClick={() => setConfirming('dismiss')}>Ignore</Button>}
        {more && <>
          <Button size="sm" variant="outline" disabled={locked} aria-label={`Download the save from ${time}`} onClick={download}>Download</Button>
          {!game.player && <SaveBoxes {...{game, save, request, time}} />}
        </>}
        <Button size="sm" variant="outline" aria-expanded={more} aria-label={`${more ? 'Fewer' : 'More'} options for the save from ${time}`} onClick={() => setMore(!more)}>{more ? 'Less' : 'More'}</Button>
      </span>
    )}
    {error && <p role="alert">{error}</p>}
  </li>;
}

function History({game, games, canPlay, request, reload}) {
  const [saves, setSaves] = useState(null);
  const [more, setMore] = useState(false);
  const [notice, setNotice] = useState('');
  const [mutating, setMutating] = useState(false);
  const {busy, error, run} = useAction();
  const locked = busy || mutating;
  const runMutation = useCallback(async work => {
    setMutating(true);
    try {await work();} finally {setMutating(false);}
  }, []);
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
      setNotice(current ? 'Uploaded. Your devices load it next.' : 'Uploaded, but it is older than your current save. Choose Use this save to switch to it.');
    });
  };
  return <div className="saves-history">
    {game.held > 0 && <p className="saves-notice">A save on hold did not continue from your current one. Use it or ignore it. It can be dropped if your vault fills up.</p>}
    {saves?.length > 0 && <ol>{saves.map(save => <SaveRow key={save.id} {...{game, save, request, runMutation}} disabled={locked} onChange={changed} />)}</ol>}
    {more && <Button size="sm" variant="outline" disabled={locked} onClick={older}>Show older saves</Button>}
    {saves?.length === 0 && !game.player && <p>No saves yet. {canPlay ? 'Play it here, push' : 'Push'} from Manic EMU, or upload a .sav file.</p>}
    {!saves && !error && <p role="status">Loading saves…</p>}
    {error && <p role="alert">{error}</p>}
    <p role="status" aria-live="polite">{notice}</p>
    {!game.player && <More label="Upload, copy or remove" defaultOpen={!game.saved_at}>
      <Field className="saves-upload">
        <FieldLabel>Upload a .sav file</FieldLabel>
        <Input type="file" disabled={locked} onChange={upload} />
      </Field>
      <SaveCarryOver {...{game, games, request}} onCopied={changed} />
      {game.uploaded && <RemoveGame {...{game, request, reload}} />}
    </More>}
  </div>;
}

function RemoveGame({game, request, reload}) {
  const [asking, setAsking] = useState(false);
  const {busy, error, run} = useAction();
  const triggerRef = useRef(null);
  const keepRef = useRef(null);
  const restore = useRef(false);
  useEffect(() => {
    if (asking) keepRef.current?.focus();
    else if (restore.current) {restore.current = false; triggerRef.current?.focus();}
  }, [asking]);
  const remove = () => run(async () => {await request(`/games/${game.id}/rom`, {method: 'DELETE'}); await reload();});
  return <div className={asking ? 'saves-confirm' : 'saves-actions'}>
    {asking ? <>
      <span>Remove the game file from Cozy Commons? Your saves stay.</span>
      <Button size="sm" variant="outline" className="saves-danger" data-agent-confirm="Remove this uploaded game file" disabled={busy} onClick={remove}>Remove game file</Button>
      <Button ref={keepRef} size="sm" variant="outline" disabled={busy} onClick={() => {restore.current = true; setAsking(false);}}>Keep it</Button>
    </> : <Button ref={triggerRef} size="sm" variant="outline" aria-label={`Remove the game file for ${game.name}`} onClick={() => setAsking(true)}>Remove game file</Button>}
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
  return <section aria-label="Add a game">
    <More label="Add a game" defaultOpen={games.length === 0}>
    <p>Use a game you dumped from your own cartridge, up to 32 MB. Only you can download it.</p>
    {count >= MAX_GAMES ? <p>You have {MAX_GAMES} games here, which is the most. Remove a game file to add another.</p> : <form key={round} onSubmit={add}>
      <Field>
        <FieldLabel>Game file</FieldLabel>
        <Input type="file" disabled={busy} onChange={choose('game')} />
      </Field>
      <Field>
        <FieldLabel>Patch (optional)</FieldLabel>
        <Input type="file" disabled={busy} onChange={choose('patch')} />
      </Field>
      <Button type="submit" variant="outline" disabled={busy || !files.game}>{busy ? 'Adding…' : 'Add game'}</Button>
    </form>}
    </More>
    {progress !== null && <label className="saves-progress">Uploading. Keep this page open.<progress max={1} value={progress} /></label>}
    <p role="status" aria-live="polite">{notice}</p>
    {addedGame && !addedGame.saved_at && <SaveCarryOver key={addedGame.id} game={addedGame} games={games} request={request} defaultOpen
      onDismiss={() => setAddedId(null)} onCopied={async message => {setAddedId(null); setNotice(message); await reload();}} />}
    {error && <p role="alert">{error}</p>}
  </section>;
}

const COVER_TRIES = 4;

function Cover({game, request}) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    if (!game.cover) return undefined;
    let gone = false;
    let url = '';
    let timer;
    const load = async tries => {
      try {
        const picture = await (await request(`/games/${game.id}/cover`)).blob();
        if (gone) return;
        url = URL.createObjectURL(picture);
        setSrc(url);
      } catch (error) {
        if (!gone && !error.refused && tries < COVER_TRIES) timer = setTimeout(load, 5000, tries + 1);
      }
    };
    load(1);
    return () => {
      gone = true;
      clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
      setSrc('');
    };
  }, [request, game.id, game.cover]);
  return <span className="saves-cover">{src && <img src={src} alt="" />}</span>;
}

function Game({game, games, play, request, reload}) {
  const [open, setOpen] = useState(false);
  const {busy, error, run} = useAction();
  const savedWhen = game.saved_at ? inlineRelative(game.saved_at) : '';
  const savedLabel = savedWhen ? `Saved ${savedWhen}` : 'No saves yet';
  return <li className="saves-game">
    {games.some(item => item.cover) && <Cover {...{game, request}} />}
    <div>
      <h3>{game.name}</h3>
      <div className="saves-meta-row">
        {game.platform && <span>{game.platform}</span>}
        <span title={game.saved_at ? exact(game.saved_at) || undefined : undefined}>{savedLabel}</span>
        {!game.available && <span>Game file removed</span>}
      </div>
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
  const triggerRef = useRef(null);
  const keepRef = useRef(null);
  const restore = useRef(false);
  useEffect(() => {
    if (asking) keepRef.current?.focus();
    else if (restore.current) {restore.current = false; triggerRef.current?.focus();}
  }, [asking]);
  const remove = () => run(async () => {await request(`/devices/${device.id}`, {method: 'DELETE'}); await reload();});
  const lastUsed = device.last_used_at ? inlineRelative(device.last_used_at) : '';
  return <li>
    <span title={`Added ${exact(device.created_at)}`}><b>{device.label}</b> {lastUsed ? `Last used ${lastUsed}` : 'Not used yet'}</span>
    {asking ? <span className="saves-confirm">
      <span>Stop {device.label} from syncing?</span>
      <Button size="sm" variant="outline" className="saves-danger" data-agent-confirm={`Remove ${device.label} from syncing`} disabled={busy} onClick={remove}>Remove {device.label}</Button>
      <Button ref={keepRef} size="sm" variant="outline" disabled={busy} onClick={() => {restore.current = true; setAsking(false);}}>Keep it</Button>
    </span> : <Button ref={triggerRef} size="sm" variant="outline" aria-label={`Remove ${device.label}`} onClick={() => setAsking(true)}>Remove</Button>}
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
  return <section aria-label="Phones and tablets">
    {devices.length > 0 && <h2>Phones and tablets</h2>}
    {devices.length > 0 && <ul className="saves-devices">{devices.map(device => <Device key={device.id} {...{device, request, reload}} />)}</ul>}
    {added ? <div className="saves-added">
      <p><b>Connect {added.label}.</b> In Manic EMU, add a RomM server with these details. The password is shown only once.</p>
      <dl>
        <CopyRow label="Server" value={`${getUrl().replace(/\/+$/, '')}/arcade/vault/romm`} />
        <CopyRow label="Username" value="cozy" />
        <CopyRow label="Password" value={added.token} secret />
      </dl>
      <p>Download your game from that server; only that copy syncs. To sync, hold the server and choose Push Changes to RomM or Pull Data from RomM. This needs Manic EMU Premium.</p>
      <Button size="sm" variant="outline" onClick={() => setAdded(null)}>Done</Button>
    </div> : <More label="Connect a phone or tablet"><form onSubmit={add}>
      <Field>
        <FieldLabel>Device name</FieldLabel>
        <Input value={label} maxLength={40} required placeholder="iPhone" autoComplete="off" onChange={event => setLabel(event.target.value)} />
      </Field>
      <Button type="submit" variant="outline" data-agent-confirm="Create a new device sync password" disabled={busy || !label.trim()}>Add device</Button>
    </form></More>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

function Saves({vault, play, installed, request, reload}) {
  const [query, setQuery] = useState('');
  const searchRef = useRef(null);

  const showSearch = vault.games.length > SEARCH_FROM;
  const terms = showSearch ? query.trim().toLowerCase().split(/\s+/).filter(Boolean) : [];
  const shown = vault.games.filter(game => terms.every(term => `${game.name} ${game.platform || ''}`.toLowerCase().includes(term)));

  return <>
    <section aria-labelledby="saves-games">
      <h2 id="saves-games">Your saves</h2>
      {!vault.fridge && <p role="alert">Cozy Fridge is not answering, so new games may be missing. Your saves are still here.</p>}
      {showSearch && <div className="saves-toolbar">
        <div className="saves-search-wrap">
          <Search size={15} className="saves-search-icon" aria-hidden="true" />
          <Input
            ref={searchRef}
            type="search"
            aria-label="Filter saved games"
            placeholder="Filter games"
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                setQuery('');
              }
            }}
          />
          {query && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="saves-clear"
              aria-label="Clear game filter"
              onClick={() => {setQuery(''); searchRef.current?.focus();}}
            >
              <X size={14} aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>}
      {vault.games.length > 0 ? (
        shown.length > 0 ? (
          <ul className="saves-games">{shown.map(game => <Game key={game.id} {...{game, request, reload}} play={installed.includes(playerOf(game)) ? play : null} games={vault.games} />)}</ul>
        ) : (
          <div className="saves-empty">
            <p role="status">No games match.</p>
            <Button type="button" size="sm" variant="outline" onClick={() => setQuery('')}>Show all games</Button>
          </div>
        )
      ) : (
        <div className="saves-empty">
          <p>No games yet. Add one below, or put it in a Cozy Fridge library named roms.</p>
        </div>
      )}
    </section>
    <AddGame count={vault.games.filter(game => game.uploaded).length} canPlay={installed.includes(PLAYER)} games={vault.games} {...{request, reload}} />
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
  const [installed, setInstalled] = useState([]);
  const {error, run} = useAction();
  const userId = session?.user?.id;
  usePageTitle('Your saves');
  useEffect(() => registerPageAgent(), []);

  const reload = useCallback(async () => setVault(await (await request('')).json()), [request]);
  useEffect(() => {
    setVault(null);
    if (userId) run(reload);
  }, [userId, run, reload]);
  useEffect(() => {
    setInstalled([]);
    if (!userId) return undefined;
    let live = true;
    arcade('/package').then(reply => reply.json())
      .then(({games = []}) => {if (live) setInstalled(games.filter(game => game.kind === 'web_bundle').map(game => game.id));}).catch(() => {});
    return () => {live = false;};
  }, [userId, arcade]);
  const play = useCallback(async game => {
    const launch = await (await arcade('/sessions', {method: 'POST', json: {game: playerOf(game)}})).json();
    rememberGame(playerOf(game));
    window.location.assign(`${launch.launch_url}#${webBundleHash(launch, game.player ? null : game.id)}`);
  }, [arcade]);

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    try {localStorage.setItem(THEME_KEY, next);} catch {/* private window */}
  }

  return <main className="arcade" data-theme={theme} data-portal>
    <header className="arcade-bar">
      <a className="arcade-home" href="/"><House size={18} className="arcade-bar-icon" aria-hidden="true" /><span className="arcade-bar-label">Cozy Commons</span></a>
      <h1><Link to="/arcade"><PortalLogo /></Link></h1>
      <button type="button" className="arcade-theme-toggle" aria-pressed={theme === 'light'} onClick={toggleTheme}>
        {theme === 'dark' ? <><Sun size={15} aria-hidden="true" /><span className="arcade-bar-label">Light</span></> : <><Moon size={15} aria-hidden="true" /><span className="arcade-bar-label">Dark</span></>}
      </button>
      <ArcadeAccount />
    </header>
    <div className="arcade-portal">
      <ArcadeSubNav active="saves" />
      <div className="arcade-profile arcade-saves">
        {session === null ? <SignInGate title="Sign in to see your saves">Saves from your phone and browser are stored in your Cozy Commons account.</SignInGate>
          : vault ? <Saves {...{vault, request, reload, play, installed}} />
            : error ? <div className="profile-empty"><p role="alert">{error}</p><Button variant="outline" onClick={() => run(reload)}>Try again</Button></div>
              : <p className="profile-loading" role="status">Loading your saves…</p>}
      </div>
    </div>
  </main>;
}
