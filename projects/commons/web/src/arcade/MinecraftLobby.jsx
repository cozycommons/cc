import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, Copy, Download, Power, RefreshCw, ShieldCheck, Trash2, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { registerPageAgent } from '@/components/ui/agent';
import { useSupabase } from '../contexts/SupabaseContext';
import { perArcadeAccount } from './perArcadeAccount.jsx';
import { rememberGame } from './recentGames';
import { ArcadeAccount, SignInGate } from './ArcadeSignIn.jsx';
import { getUrl } from '../api';
import SproutCompanion from './SproutCompanion';
import './minecraft-lobby.css';

const DEFAULT_ADDRESS = 'cozycommons.dev:25565';

function statusCopy(server, session, failed) {
  if (session === null) {
    return { label: 'Server status', tone: 'muted', detail: 'Sign in to check whether the server is online.' };
  }
  if (failed) {
    return { label: 'Status unavailable', tone: 'warn', detail: 'Refresh the status before joining.' };
  }
  if (!server) {
    return { label: 'Checking server…', tone: 'muted', detail: 'Checking whether the world is ready to join.' };
  }
  if (server.state === 'unconfigured') {
    return { label: 'Not configured', tone: 'muted', detail: 'Server startup is unavailable.' };
  }
  if (server.state === 'unreachable') {
    return { label: 'Unreachable', tone: 'warn', detail: 'We’ll check again automatically. You can also refresh the status.' };
  }
  if (server.state === 'online' || server.ready) {
    const count = Number(server.players_online || 0);
    return {
      label: count > 0 ? `Online · ${count} ${count === 1 ? 'player' : 'players'}` : 'Online · Ready',
      tone: 'online',
      detail: count > 0
        ? 'World is live. Auto-hibernates 10 minutes after everyone leaves.'
        : 'Server is awake and ready to join. Sleeps after 10 minutes idle.',
    };
  }
  if (server.state === 'starting' || server.running) {
    return { label: 'Waking up…', tone: 'starting', detail: 'We’ll check automatically and let you know when you can join.' };
  }
  return {
    label: 'Asleep · 0 MB RAM',
    tone: 'asleep',
    detail: 'Choose Wake Server before joining from Prism Launcher.',
  };
}

function MinecraftLobby({ session }) {
  const { supabase } = useSupabase();
  const api = getUrl().replace(/\/$/, '');

  const [data, setData] = useState(null);
  const pendingStatus = useRef(null);
  const [statusFailed, setStatusFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [username, setUsername] = useState(null);
  const [saving, setSaving] = useState(false);
  const [waking, setWaking] = useState(false);
  const [slowStart, setSlowStart] = useState(false);
  const [copyResult, setCopyResult] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => registerPageAgent(), []);

  const request = useCallback(async (path, method = 'GET', body, signal) => {
    const { data: res } = await supabase.auth.getSession();
    const token = res?.session?.access_token;
    if (!token) throw new Error('Sign in with Cozy Commons to manage your Minecraft access.');
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const resp = await fetch(`${api}/arcade/minecraft/${path}`, {
      method,
      headers,
      signal,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const payload = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const message = payload.detail || payload.error;
      throw new Error(typeof message === 'string' ? message : message?.message || `Request failed (${resp.status})`);
    }
    return payload;
  }, [api, supabase]);

  const loadStatus = useCallback(async () => {
    if (!session || pendingStatus.current) return;
    const controller = new AbortController();
    pendingStatus.current = controller;
    setRefreshing(true);
    const timeout = setTimeout(() => controller.abort(), 12_000);
    try {
      const payload = await request('status', 'GET', undefined, controller.signal);
      if (pendingStatus.current !== controller) return;
      if (!payload.server?.state) throw new Error('Missing server status');
      setStatusFailed(false);
      setData(payload);
      setUsername((prev) => prev ?? payload.me?.username ?? '');
    } catch {
      if (pendingStatus.current === controller) setStatusFailed(true);
    } finally {
      clearTimeout(timeout);
      if (pendingStatus.current === controller) {
        pendingStatus.current = null;
        setRefreshing(false);
      }
    }
  }, [request, session]);

  function cancelStatus() {
    pendingStatus.current?.abort();
    pendingStatus.current = null;
    setRefreshing(false);
  }

  useEffect(() => {
    loadStatus();
    return cancelStatus;
  }, [loadStatus]);

  const server = data?.server;
  const state = server?.state;
  useEffect(() => {
    if (!session || saving || waking) return undefined;
    const ms = state === 'starting' ? 2000 : state === 'online' || state === 'unreachable' ? 15000 : 0;
    if (!ms) return undefined;
    const id = setInterval(loadStatus, ms);
    return () => clearInterval(id);
  }, [session, state, loadStatus, saving, waking]);

  useEffect(() => {
    if (state !== 'starting') return undefined;
    const id = setTimeout(() => setSlowStart(true), 30_000);
    return () => {
      clearTimeout(id);
      setSlowStart(false);
    };
  }, [state]);

  useEffect(() => {
    if (!copyResult?.copied) return undefined;
    const id = setTimeout(() => setCopyResult(null), 1800);
    return () => clearTimeout(id);
  }, [copyResult]);

  async function handleLink(event) {
    event.preventDefault();
    const trimmed = username?.trim();
    if (!trimmed) return;
    cancelStatus();
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await request('link', 'POST', { username: trimmed });
      setUsername(res.me?.username || trimmed);
      setData((prev) => ({
        server: prev?.server || null,
        me: res.me,
        allowlist: res.allowlist,
      }));
      setNotice(
        res.sync?.reloaded
          ? `Linked ${res.me.username} and reloaded the live allowlist.`
          : `Linked ${res.me.username} to the Cozy allowlist.`
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleUnlink() {
    cancelStatus();
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await request('link', 'DELETE');
      setUsername('');
      setData((prev) => ({
        server: prev?.server || null,
        me: res.me,
        allowlist: res.allowlist,
      }));
      setNotice('Removed your Minecraft account from the Cozy allowlist.');
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleWake() {
    cancelStatus();
    setWaking(true);
    setError('');
    setNotice('');
    try {
      const res = await request('wake', 'POST');
      if (!res.server?.state) throw new Error('Could not confirm startup. Refresh the server status.');
      rememberGame('minecraft-beta');
      setData((prev) => ({
        ...(prev || { me: { linked: false }, allowlist: [] }),
        server: res.server,
      }));
      setStatusFailed(false);
    } catch (err) {
      setError(err.message);
    } finally {
      setWaking(false);
    }
  }

  async function copy(value) {
    try {
      await navigator.clipboard.writeText(value);
      setCopyResult({ value, copied: true });
    } catch {
      setCopyResult({ value, copied: false });
    }
  }

  const packUrl = `${api}/arcade/minecraft/prism-pack.zip`;
  const shadersPackUrl = `${api}/arcade/minecraft/prism-pack.zip?preset=shaders`;
  const minimalPackUrl = `${api}/arcade/minecraft/prism-pack.zip?preset=minimal`;

  const status = statusCopy(server, session, statusFailed);
  const copied = copyResult?.copied && copyResult.value;
  const address = server?.address || DEFAULT_ADDRESS;
  const allowlist = data?.allowlist || [];
  const me = data?.me;

  return (
    <main className="mc-lobby">
      <div className="mc-shell">
        <nav className="mc-nav" aria-label="Breadcrumb">
          <Link to="/arcade">← All Games</Link>
          <div className="mc-nav-end">
            <span className="mc-version-pill">Minecraft {server?.version || 'Beta 1.7.3'}</span>
            <ArcadeAccount />
          </div>
        </nav>

        <header className="mc-hero">
          <div className="mc-hero-copy">
            <h1>Beta Minecraft Server</h1>
            <p className="mc-lead">
              Classic Beta 1.7.3 survival with real Mojang sign-in and a Cozy Commons allowlist.
              Play on Windows or an Apple Silicon Mac with Prism Launcher.
            </p>
          </div>
          <div className="mc-status-card" data-tone={status.tone}>
            <div className="mc-status-top">
              <span className="mc-dot" aria-hidden="true" />
              <strong role="status">{status.label}</strong>
              {session && (
                <Button
                  type="button"
                  className="mc-icon-btn"
                  size="icon" variant="ghost"
                  onClick={loadStatus}
                  disabled={refreshing || waking || saving}
                  aria-label="Refresh server status"
                  title="Refresh status"
                >
                  <RefreshCw size={14} aria-hidden="true" />
                </Button>
              )}
            </div>
            <p className="mc-status-detail" role="status">
              {slowStart && !statusFailed ? 'Startup is taking longer than usual. We’re still checking the server.' : status.detail}
            </p>
            <div className="mc-address-row">
              <code>{address}</code>
              <Button type="button" className="mc-btn mc-btn-secondary" onClick={() => copy(address)}>
                {copied === address ? <><Check size={14} aria-hidden="true" /> Copied</> : <><Copy size={14} aria-hidden="true" /> Copy</>}
              </Button>
            </div>
            {copyResult?.value === address && !copyResult.copied && (
              <p className="mc-status-detail" role="status">Select the address above and copy it manually.</p>
            )}
            {session && state && state !== 'unconfigured' && !statusFailed && (
              <div className="mc-status-actions">
                <Button
                  type="button"
                  className="mc-btn mc-btn-primary"
                  disabled={waking || !['asleep', 'unreachable'].includes(state)}
                  onClick={handleWake}
                >
                  <Power size={15} aria-hidden="true" />
                  {waking ? 'Waking…' : state === 'online' ? 'Server Online' : state === 'starting' ? 'Waking up…' : 'Wake Server'}
                </Button>
              </div>
            )}
          </div>
        </header>

        {error && <p className="mc-banner mc-banner-error" role="alert">{error}</p>}
        {notice && <p className="mc-banner mc-banner-ok" role="status">{notice}</p>}

        {session === null ? (
          <SignInGate title="Sign in to play Beta Minecraft">
            The server only lets in Cozy Commons members. Sign in to link your Minecraft Java username and wake it.
          </SignInGate>
        ) : data && (
          <div className="mc-grid">
            <section className="mc-card" aria-labelledby="mc-link-heading">
              <h2 id="mc-link-heading"><ShieldCheck size={18} aria-hidden="true" /> Your Minecraft Account</h2>
              <p className="mc-muted">
                Enter your Minecraft Java username. Cozy checks it with Mojang so typos are caught
                right away and keeps the server allowlist synced automatically.
              </p>
              <form className="mc-link-form" onSubmit={handleLink}>
                <label className="mc-sr-only" htmlFor="mc-username-input">Minecraft Java username</label>
                <Input
                  id="mc-username-input"
                  type="text"
                  value={username ?? ''}
                  onValueChange={setUsername}
                  placeholder="Minecraft Java username"
                  minLength={3}
                  maxLength={16}
                  pattern="[A-Za-z0-9_]{3,16}"
                  disabled={saving}
                  required
                />
                <Button type="submit" className="mc-btn mc-btn-primary" disabled={saving}>
                  {saving ? 'Verifying…' : me?.linked ? 'Update name' : 'Verify & Allowlist'}
                </Button>
              </form>
              {me?.linked && (
                <div className="mc-linked-pill">
                  <span>
                    Allowlisted as <strong>{me.username}</strong>
                    {me.verified ? ' · Mojang verified' : ''}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    data-agent-confirm="Remove your Minecraft account from the server allowlist"
                    className="mc-link-remove"
                    onClick={handleUnlink}
                    disabled={saving}
                  >
                    <Trash2 size={14} aria-hidden="true" /> Unlink
                  </Button>
                </div>
              )}
            </section>

            <section className="mc-card" aria-labelledby="mc-allowlist-heading">
              <h2 id="mc-allowlist-heading">
                <Users size={18} aria-hidden="true" /> Cozy Allowlist
                <span className="mc-count">{allowlist.length}</span>
              </h2>
              {allowlist.length === 0 ? (
                <p className="mc-muted">No Cozy members have linked a Minecraft username yet.</p>
              ) : (
                <ul className="mc-roster">
                  {allowlist.map((entry) => {
                    const profileTo = entry.is_me
                      ? '/arcade/profile'
                      : entry.commons_username && entry.has_profile
                        ? `/arcade/profile/${encodeURIComponent(entry.commons_username)}`
                        : null;
                    return (
                      <li key={entry.username} className={entry.is_me ? 'is-me' : ''}>
                        <div>
                          <strong>{entry.username}</strong>
                          <span>
                            {profileTo ? (
                              <Link to={profileTo} style={{ color: '#a9d9b4', textDecoration: 'underline' }}>
                                {entry.display_name}
                              </Link>
                            ) : (
                              entry.display_name
                            )}
                            {entry.is_me ? ' (you)' : ''}
                          </span>
                        </div>
                        {entry.verified && <span className="mc-verified-tag">Mojang</span>}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
        )}

        {session && (
          <SproutCompanion api={api} supabase={supabase} request={request} />
        )}

        <section className="mc-card mc-guide" aria-labelledby="mc-guide-heading">
          <div className="mc-guide-head">
            <div>
              <h2 id="mc-guide-heading">How to join (Windows &amp; Apple Silicon Mac)</h2>
              <p className="mc-muted mc-guide-sub">
                1-click Cozy QoL pack includes Babric b1.7.3, Apple Silicon LWJGL 2, MojangFix
                (official capes, modern skins &amp; direct Mojang auth), Recipe Book (HowManyItems),
                FOV Slider, InventoryTweaks (sort &amp; drag-craft), Entity Culling, Zume zoom,
                EnviroSoundBeta (cave reverb &amp; acoustics), native HD texture pack support, and our saved server.
              </p>
            </div>
            <div className="mc-pack-actions">
              <a className="mc-btn mc-btn-primary" href={packUrl} download="cozy-beta-1.7.3-qol-prism.zip">
                <Download size={15} aria-hidden="true" /> Download Cozy QoL Pack
              </a>
              <a className="mc-btn mc-btn-secondary" href={shadersPackUrl} download="cozy-beta-1.7.3-shaders-prism.zip">
                <Download size={14} aria-hidden="true" /> + Shaders Pack
              </a>
              <Button type="button" className="mc-btn mc-btn-secondary" onClick={() => copy(packUrl)}>
                {copied === packUrl ? <><Check size={14} aria-hidden="true" /> Copied URL</> : <><Copy size={14} aria-hidden="true" /> Copy Import URL</>}
              </Button>
              {copyResult?.value === packUrl && !copyResult.copied && (
                <div className="mc-copy-fallback" role="status">
                  Copy this URL into Prism Launcher
                  <code>{packUrl}</code>
                </div>
              )}
              <a className="mc-minimal-link" href={minimalPackUrl} download="cozy-beta-1.7.3-minimal-prism.zip">
                Minimal vanilla pack
              </a>
            </div>
          </div>
          <ol className="mc-steps">
            <li>
              <strong>Install Prism Launcher</strong> (<a href="https://prismlauncher.org/" target="_blank" rel="noreferrer">prismlauncher.org</a>)
              and sign in with your Microsoft / Minecraft account.
            </li>
            <li>
              <strong>Import the Cozy Pack:</strong> Click <strong>Download Cozy QoL Pack</strong> above and drag the{' '}
              <code>.zip</code> onto Prism — or click <strong>Add Instance → Import</strong> and paste the import URL.
              Prism downloads Beta 1.7.3 directly from Mojang and all QoL mods directly from Modrinth.
            </li>
            <li>
              <strong>Wake &amp; Play:</strong> Link your Minecraft Java username above, click{' '}
              <strong>Wake Server</strong>, then launch and open <strong>Multiplayer</strong> —{' '}
              <code>{address}</code> is already saved!
              <span className="mc-mac-note">
                Works on Windows and Apple Silicon Macs (Java 17/21 supported automatically by Babric).
                The optional <strong>+ Shaders Pack</strong> adds Macula GLSL shaders + 3 switchable shader profiles
                (<strong>CozyGoldenHour</strong>, <strong>CozyClassicShadows</strong> with dynamic sun shadows, and
                high-FPS <strong>CozyVanillaPlus</strong> — swap anytime in Video Settings → Shaders, or drop in any
                Beta 1.7.3 HD texture pack). Zero copyrighted game files are hosted by Cozy Commons.
              </span>
            </li>
          </ol>
          <div className="mc-perks" aria-label="Server survival perks">
            <p className="mc-perks-title">Active server survival perks (type <code>/cozyqol</code> in chat)</p>
            <ul className="mc-perks-list">
              <li><strong>Timber:</strong> Chop tree logs with an axe (hold Sneak for 1 log)</li>
              <li><strong>VeinMiner:</strong> Hold Sneak + mine ores or clay to harvest the whole vein</li>
              <li><strong>3×3 Clear:</strong> Hold Sneak + iron/diamond pickaxe or shovel on stone, dirt, sand, or netherrack</li>
              <li><strong>1-Player Sleep:</strong> Any one player in bed skips the night</li>
              <li><strong>Sturdy &amp; Ice Boats:</strong> Docks won&apos;t shatter boats, breaking drops a whole boat, and boats glide fast on Ice</li>
            </ul>
          </div>
        </section>
      </div>
    </main>
  );
}

export default perArcadeAccount(MinecraftLobby);
