import React, {useEffect, useRef, useState} from 'react';
import {useSupabase} from '../contexts/SupabaseContext';
import {getUrl} from '../api';
import Controls from './Controls';
import ModeLobby, {PREVIEW_GAMES} from './ModeLobby';
import TouchControls from './TouchControls';
import './arcade.css';

// What each game's run history shows; games without an entry show only the date.
const SUMMARIES = {
  sprint: run => <>{run.metrics.lines ?? 0} / 40 lines{run.metrics.elapsed_ms != null && <> · {(run.metrics.elapsed_ms / 1000).toFixed(1)} s</>}</>,
  marathon: run => <>{run.metrics.score ?? 0} points · level {run.metrics.level ?? 1} · {run.metrics.lines ?? 0} lines</>,
  battle: run => <>{run.metrics.won ? 'Won' : run.metrics.tied ? 'Tied' : 'Lost'}{run.metrics.kos != null && <> · {run.metrics.kos} KOs</>}{run.metrics.rank != null && <> · rank {run.metrics.rank}</>}</>,
};
const TAGLINES = {sprint: 'Clear 40 lines', marathon: 'Survive as the speed rises', battle: 'Knock out the built-in opponent'};

export default function Arcade() {
  const {supabase} = useSupabase();
  const [session, setSession] = useState(undefined);
  const [settings, setSettings] = useState(null);
  const [controls, setControls] = useState(null);
  const [runs, setRuns] = useState([]);
  const [error, setError] = useState('');
  const [launch, setLaunch] = useState(null);
  const [saved, setSaved] = useState(false);
  const [bundle, setBundle] = useState(null);
  const [installing, setInstalling] = useState(false);
  const [finished, setFinished] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [game, setGame] = useState('sprint');
  const launchPending = useRef(false);
  const replay = useRef(null);
  const frame = useRef(null);
  const stage = useRef(null);
  const [inputReady, setInputReady] = useState(false);
  const [touch, setTouch] = useState(() => window.matchMedia?.('(pointer: coarse)').matches ?? navigator.maxTouchPoints > 0);
  const [haptics, setHaptics] = useState(false);
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone;
  const [panel, setPanel] = useState(false);
  const panelButton = useRef(null);
  const panelClose = useRef(null);
  const runBefore = useRef(null);

  const api = getUrl().replace(/\/$/, '');
  // The server names the separate player origin when one is configured.
  const frameSource = launch?.frame || api + '/arcade/frame';
  const frameOrigin = new URL(frameSource, location.href).origin;

  useEffect(() => {
    const manifest = document.createElement('link');
    manifest.rel = 'manifest';
    manifest.href = '/arcade.webmanifest';
    const icon = document.createElement('link');
    icon.rel = 'apple-touch-icon';
    icon.href = '/arcade-icon.png';
    document.head.append(manifest, icon);
    return () => {manifest.remove(); icon.remove();};
  }, []);

  async function request(path, method = 'GET', body) {
    const {data} = await supabase.auth.getSession();
    if (!data.session) throw new Error('Sign in to play.');
    const response = await fetch(api + '/arcade/' + path, {
      method, headers: {'Authorization': 'Bearer ' + data.session.access_token, 'Content-Type': 'application/json'},
      ...(body === undefined ? {} : {body: JSON.stringify(body)})
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(typeof data.detail === 'string' ? data.detail : 'Unable to save arcade settings.');
    }
    return response.json();
  }
  useEffect(() => {
    if (!supabase) return;
    supabase.auth.getSession().then(({data}) => setSession(data.session));
    const {data: {subscription}} = supabase.auth.onAuthStateChange((_event, value) => {
      setSession(previous => {
        if (previous?.user.id !== value?.user.id) {setLaunch(null); setSettings(null); setControls(null); setRuns([]); setBundle(null); setFinished(false); setGame('sprint');}
        return value;
      });
    });
    return () => subscription.unsubscribe();
  }, [supabase]);
  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    Promise.all([request('profile'), request('package')]).then(([profile, installed]) => {
      if (cancelled) return;
      setSettings(profile); setBundle(installed);
      if (installed.games?.length && !installed.games.some(entry => entry.id === game)) setGame(installed.games[0].id);
    }).catch(err => {if (!cancelled) setError(err.message);});
    return () => {cancelled = true;};
  }, [session?.user.id]);
  // Controls and history belong to the selected game.
  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    Promise.all([request('controls?game=' + game), request('runs?game=' + game)]).then(([bindable, history]) => {
      if (!cancelled) {setControls(bindable); setRuns(history);}
    }).catch(err => {if (!cancelled) setError(err.message);});
    return () => {cancelled = true;};
  }, [session?.user.id, game]);
  useEffect(() => {
    const receive = event => {
      if (event.origin !== frameOrigin || event.source !== frame.current?.contentWindow) return;
      if (event.data?.type === 'arcade-ready') {
        if (launch) frame.current.contentWindow.postMessage({type: 'arcade-launch', launch, settings}, frameOrigin);
      }
      if (event.data?.type === 'arcade-input-ready' && launch) setInputReady(true);
      if (event.data?.type === 'arcade-result' && launch) {
        setFinished(true);
        request('runs?game=' + launch.game).then(setRuns).catch(err => setError(err.message));
      }
      if (event.data?.type === 'arcade-error') setError('The game could not continue. Start a new game to retry.');
    };
    addEventListener('message', receive);
    return () => removeEventListener('message', receive);
  }, [launch, settings, frameOrigin]);
  useEffect(() => {if (finished) replay.current?.focus();}, [finished]);
  useEffect(() => {
    if (!panel) return;
    panelClose.current?.focus();
    // Controls marks an Escape it uses to cancel a binding.
    const close = event => {if (event.key === 'Escape' && !event.defaultPrevented) closePanel();};
    addEventListener('keydown', close);
    return () => removeEventListener('keydown', close);
  }, [panel]);
  function closePanel() {setPanel(false); panelButton.current?.focus();}
  async function play() {
    if (launchPending.current) return;
    launchPending.current = true; setLaunching(true);
    setError(''); setSaved(false);
    try {
      const profile = await request('profile', 'PUT', settings);
      setSettings(profile);
      const next = await request('sessions', 'POST', {game});
      runBefore.current = runs[0]?.id ?? null;
      setInputReady(false); setLaunch(next); setFinished(false);
    } catch (err) {setError(err.message);}
    finally {launchPending.current = false; setLaunching(false);}
  }
  async function save() {
    setError('');
    try {await request('profile', 'PUT', settings); setSaved(true);}
    catch (err) {setError(err.message);}
  }
  async function install(file) {
    if (!file) return;
    setInstalling(true); setError('');
    try {
      const {data} = await supabase.auth.getSession();
      const response = await fetch(api + '/arcade/package', {method:'POST',
        headers:{Authorization:'Bearer ' + data.session.access_token, 'Content-Type':'application/gzip'}, body:file});
      const result = await response.json();
      if (!response.ok) throw new Error(result.detail || 'Unable to install the game package.');
      setBundle(await request('package'));
    } catch (err) {setError(err.message);}
    finally {setInstalling(false);}
  }
  function update(name, value) {setSettings(previous => ({...previous, [name]: value})); setSaved(false);}
  function returnToModes() {
    setInputReady(false); setLaunch(null); setFinished(false); setError('');
    if (stage.current && document.fullscreenElement === stage.current) void document.exitFullscreen();
  }
  function choose(next) {
    if (next === game) return;
    setGame(next); returnToModes();
  }
  function rebind(binding) {
    setControls(previous => ({...previous, binding}));
    setSettings(previous => ({...previous, controls: {...previous.controls, [controls.game]: binding}})); setSaved(false);
  }
  async function fullscreen() {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await stage.current?.requestFullscreen?.();
  }
  function touchInput(action, down) {
    const player = frame.current;
    if (!player?.contentWindow) return;
    if (down && document.activeElement !== player) player.contentWindow.focus();
    player.contentWindow.postMessage({type: 'arcade-touch', action, down}, frameOrigin);
  }
  const current = bundle?.games?.find(entry => entry.id === game) || (bundle?.installed ? {id: 'sprint', title: 'Sprint'} : null);
  const latest = runs[0];
  // The run list is refreshed after a result, so a new complete top entry is this game's run.
  const outcome = finished && latest?.complete && latest.id !== runBefore.current && SUMMARIES[latest.game || game];
  const installer = bundle?.can_install && <label className="arcade-install">Install game package
    <input type="file" accept=".tar.gz,application/gzip" disabled={installing} onChange={event => install(event.target.files[0])}/>
    {installing && <span role="status">Installing…</span>}</label>;
  const modes = bundle?.games?.length ? bundle.games : current ? [current] : [];
  const touchAvailable = Boolean(launch?.input?.targets && Object.keys(launch.input.targets).length);
  const runHistory = <section className="arcade-runs" aria-labelledby="arcade-runs-title">
            <div className="arcade-runs-head"><h2 id="arcade-runs-title">Recent runs</h2>
              <button onClick={() => request('runs?game=' + game).then(setRuns).catch(err => setError(err.message))}>Refresh runs</button></div>
            {!runs.length ? <p>No runs yet.</p> : <ol>{runs.map(run => <li key={run.id} className={run.complete ? undefined : 'arcade-incomplete'}>
              <span>{run.complete && SUMMARIES[run.game || game] ? SUMMARIES[run.game || game](run) : run.complete ? 'Recorded' : 'Started'}</span>
              <time dateTime={new Date(run.started_at * 1000).toISOString()}>{new Date(run.started_at * 1000).toLocaleString(undefined, {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'})}</time>
            </li>)}</ol>}
          </section>;
  return <main className="arcade" data-game={game}>
    <header className="arcade-bar">
      <a className="arcade-home" href="/">Cozy Commons</a>
      <h1>Arcade</h1>
      {launch && <button onClick={returnToModes} disabled={launching}>← Modes</button>}
      {session && settings && <button ref={panelButton} className="arcade-panel-toggle" aria-expanded={panel} aria-controls="arcade-settings" onClick={() => setPanel(open => !open)}>Settings</button>}
    </header>
    {error && <p className="arcade-error" role="alert">{error}</p>}
    {session === undefined ? <p className="arcade-loading" role="status">Opening Arcade…</p> : !session ? <ModeLobby games={PREVIEW_GAMES} selected={game} onSelect={choose}>
      <button className="arcade-play" onClick={() => supabase?.auth.signInWithOAuth({provider: 'google', options: {redirectTo: location.href}})}>Sign in to play</button>
    </ModeLobby> :
      settings && <>
        {!launch ? <><ModeLobby games={modes} selected={game} onSelect={next => {if (!launching) choose(next);}}>
          {bundle && !bundle.installed && <p role="status">The game package has not been installed.</p>}
          {bundle && !bundle.installed && installer}
          <button className="arcade-play" onClick={play} disabled={!bundle?.installed || installing || launching}>{launching ? 'Starting…' : 'Play'}</button>
          {touch && !standalone && !document.fullscreenEnabled &&
            <p className="arcade-note">On iPhone, open Safari’s Share menu and tap Add to Home Screen for more room to play.</p>}
        </ModeLobby>{current && <div className="arcade-lobby-history">{runHistory}</div>}</> : <div className="arcade-layout" data-touch={touch && touchAvailable || undefined}>
        <div className="arcade-stage" ref={stage} data-touch={touch && touchAvailable || undefined}>
          <div className="arcade-board">
            <iframe key={launch.id} ref={frame} src={frameSource} title={(launch.title || 'Sprint') + ' game'} sandbox="allow-scripts allow-same-origin" allow="autoplay; gamepad" />
            {finished && <section className="arcade-finish" aria-label="Run finished">
              <div>
                <h2>Run finished</h2>
                {outcome && <p className="arcade-outcome">{outcome(latest)}</p>}
                <button ref={replay} className="arcade-play" onClick={play} disabled={launching}>{launching ? 'Starting…' : 'Play again'}</button>
              </div>
            </section>}
          </div>
          <button className="arcade-exit-fullscreen" onMouseDown={event => event.preventDefault()}
            onClick={() => void document.exitFullscreen()}>Exit fullscreen</button>
          {touch && inputReady && touchAvailable && !finished &&
            <TouchControls key={launch.id} targets={launch.input.targets} onInput={touchInput} haptics={haptics}/>}
        </div>
        <aside className="arcade-side">
          {current && <div className="arcade-mode"><h2>{current.title}</h2>{TAGLINES[current.id] && <p>{TAGLINES[current.id]}</p>}</div>}
          <div className="arcade-actions">
            {!finished && <button onClick={play} disabled={!bundle?.installed || installing || launching}>{launching ? 'Starting…' : 'New game'}</button>}
            {/* Keep pointer interaction here from stealing the movie's keyboard focus. */}
            {document.fullscreenEnabled && <button onMouseDown={event => event.preventDefault()} onClick={() => fullscreen().catch(() => setError('Fullscreen is unavailable.'))}>Fullscreen</button>}
          </div>
          {touchAvailable && <div className="arcade-actions">
            <button aria-pressed={touch} onMouseDown={event => event.preventDefault()} onClick={() => setTouch(value => !value)}>Touch controls</button>
            {touch && navigator.vibrate && <button aria-pressed={haptics} onMouseDown={event => event.preventDefault()} onClick={() => setHaptics(value => !value)}>Haptics</button>}
          </div>}
          {runHistory}
        </aside>
        </div>}
        {panel && <aside id="arcade-settings" className="arcade-drawer" aria-label="Settings">
          <div className="arcade-drawer-head"><h2>Settings</h2><button ref={panelClose} onClick={closePanel}>Close</button></div>
          <section className="arcade-settings" aria-label="Handling">
            <label>DAS <select value={settings.das_ms} onChange={e => update('das_ms', Number(e.target.value))}>{[280,200,150,133,120].map(ms => <option key={ms} value={ms}>{ms} ms</option>)}</select></label>
            <label>ARR <select value={settings.arr_ms} onChange={e => update('arr_ms', Number(e.target.value))}>{[50,35,17,7,0].map(ms => <option key={ms} value={ms}>{ms} ms</option>)}</select></label>
            <label>Frame rate <select value={settings.frame_rate} onChange={e => update('frame_rate', Number(e.target.value))}>{[0,60,100,144,240].map(rate => <option key={rate} value={rate}>{rate ? rate + ' fps' : 'Game default'}</option>)}</select></label>
            <label className="arcade-check"><input type="checkbox" checked={settings.sound} onChange={e => update('sound', e.target.checked)}/>Sound</label>
          </section>
          {controls?.game === game && <Controls actions={controls.actions} binding={controls.binding} onChange={rebind}/>}
          <p className="arcade-note">Settings and controls apply to the next game.</p>
          <div className="arcade-drawer-foot"><button className="arcade-save" onClick={save}>Save settings</button>{saved && <span role="status">Saved</span>}</div>
          {bundle?.installed && installer}
        </aside>}
      </>}
  </main>;
}
