import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Clock,
  Film,
  Flame,
  Home,
  Laptop,
  LogOut,
  Moon,
  Pencil,
  RotateCcw,
} from 'lucide-react';
import { useWebMCP } from 'use-webmcp-tool';
import { useCozyAuth } from '../auth/useCozyAuth';
import SiteHeader from '../components/SiteHeader.jsx';
import { registerPageAgent } from '../components/ui/agent.js';
import { Button } from '../components/ui/button.jsx';
import { SegmentedControl, SegmentedControlItem } from '../components/ui/segmented-control.jsx';
import { SmartHomeIcon } from '../projects/ProjectIcons.jsx';
import ApartmentView from './ApartmentView.jsx';
import { createStubHomeController, SCENE_CATALOG } from './homeController.js';
import { readHome } from './homeStatus.js';
import LayoutEditor from './LayoutEditor.jsx';
import {
  FURNITURE_CATALOG,
  loadSavedLocalLayout,
  normalizeLayoutInput,
  saveLocalLayout,
} from './layoutSchema.js';
import RoomControls from './RoomControls.jsx';
import {
  fetchHomeState,
  resetHomeApiCache,
  rotateHomeToken,
  updateHomeProfile,
} from './smartHomeApi';
import '../design/commons-theme.css';
import '@cozy/design-system/cozy-wabi/quiet.css';
import './smart-home.css';

const REFRESH_MS = 15_000;

const SCENE_ICONS = {
  'scene.home': Home,
  'scene.work': Laptop,
  'scene.movie': Film,
  'scene.cook': Flame,
  'scene.sleep': Moon,
  'scene.away': LogOut,
};

function Page({ children }) {
  return (
    <div className="commons-theme commons-quiet sh-home">
      <SiteHeader product="Smart Home" to="/smart-home" icon={<SmartHomeIcon />} />
      <main>{children}</main>
    </div>
  );
}

function Connect({ supabase, hasToken, onTrySimulated }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function create() {
    setBusy(true);
    setError('');
    try {
      setToken((await rotateHomeToken(supabase)).token);
    } catch (reason) {
      setError(reason.message || 'Couldn’t create a key. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="sh-connect-card" aria-label="Connect your home">
      <h1>Connect Home Assistant</h1>
      {token ? (
        <>
          <p>Paste this key into Home Assistant. It is shown only once.</p>
          <code data-agent-secret>{token}</code>
        </>
      ) : hasToken ? (
        <p>Your key is ready. This page updates as soon as Home Assistant pushes its first snapshot.</p>
      ) : (
        <>
          <p>Create a key so Home Assistant can push apartment updates here.</p>
          <div className="sh-actions">
            <Button type="button" disabled={busy} onClick={create}>Create connection key</Button>
            <Button type="button" variant="outline" onClick={onTrySimulated}>Use interactive controls</Button>
          </div>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function useLiveHomeState({ enabled, user, supabase }) {
  const [result, setResult] = useState({ owner: null, state: null, error: '', at: 0 });
  const owner = enabled && user ? user.id : null;

  const load = useCallback(async (isCurrent = () => true) => {
    if (!owner) return;
    try {
      const state = await fetchHomeState(supabase);
      if (isCurrent()) setResult({ owner, state, error: '', at: Date.now() });
    } catch (reason) {
      if (!isCurrent()) return;
      setResult((previous) => ({
        owner,
        state: previous.owner === owner ? previous.state : null,
        error: reason.message || 'Couldn’t load your home.',
        at: Date.now(),
      }));
    }
  }, [owner, supabase]);

  useEffect(() => {
    if (!owner) {
      resetHomeApiCache();
      return undefined;
    }
    let current = true;
    const refresh = () => load(() => current);
    refresh();
    const timer = window.setInterval(refresh, REFRESH_MS);
    return () => {
      current = false;
      window.clearInterval(timer);
    };
  }, [load, owner]);

  return { ...(result.owner === owner ? result : { state: null, error: '', at: 0 }), reload: load };
}

export default function SmartHomeApp() {
  const { loading, user, supabase, signIn } = useCozyAuth();
  const [params, setParams] = useSearchParams();

  const controllerRef = useRef(null);
  if (!controllerRef.current) {
    const savedLocal = loadSavedLocalLayout();
    controllerRef.current = createStubHomeController(savedLocal?.layout ?? null, savedLocal?.devicePins ?? null);
  }
  const controller = controllerRef.current;

  const [stubState, setStubState] = useState(() => controller.getState());
  const [stubAt, setStubAt] = useState(() => Date.now());
  const [announcement, setAnnouncement] = useState('');
  const [editingLayout, setEditingLayout] = useState(false);
  const [savingLayout, setSavingLayout] = useState(false);
  const [saveError, setSaveError] = useState('');

  useEffect(() => controller.subscribe((next) => {
    setStubState(next);
    setStubAt(Date.now());
  }), [controller]);

  useEffect(() => registerPageAgent(), []);

  const explicitSample = params.has('sample');
  const rawMode = params.get('mode');
  const signedOut = !loading && !user;

  const shouldFetchLive = !explicitSample && Boolean(user) && rawMode !== 'simulated';
  const live = useLiveHomeState({ enabled: shouldFetchLive, user, supabase });

  useEffect(() => {
    if (live.state?.profile?.layout?.rooms?.length) {
      controller.setLayout(live.state.profile.layout, live.state.profile.device_pins);
    }
  }, [controller, live.state?.profile?.layout, live.state?.profile?.device_pins]);

  const effectiveMode = useMemo(() => {
    if (explicitSample || rawMode === 'simulated') return 'simulated';
    if (rawMode === 'live') return 'live';
    if (signedOut) return 'simulated';
    return 'live';
  }, [explicitSample, rawMode, signedOut]);

  const setMode = useCallback((nextMode) => {
    setEditingLayout(false);
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      next.delete('sample');
      if (nextMode === 'simulated') next.set('mode', 'simulated');
      else next.set('mode', 'live');
      return next;
    }, { replace: true });
  }, [setParams]);

  const selectRoom = useCallback((id) => {
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set('room', id);
      return next;
    }, { replace: true });
  }, [setParams]);

  const persistLayout = useCallback(async (nextLayout, nextPins) => {
    setSavingLayout(true);
    setSaveError('');
    try {
      controller.setLayout(nextLayout, nextPins);
      saveLocalLayout(nextLayout, nextPins);
      if (user && supabase && typeof updateHomeProfile === 'function') {
        await updateHomeProfile(supabase, {
          layout: nextLayout,
          ...(nextPins && Object.keys(nextPins).length > 0 ? { device_pins: nextPins } : {}),
        });
        await live.reload();
      }
      setEditingLayout(false);
      setAnnouncement('Saved apartment layout.');
    } catch (reason) {
      setSaveError(reason.message || 'Couldn’t save apartment layout.');
    } finally {
      setSavingLayout(false);
    }
  }, [controller, live, supabase, user]);

  const importLayoutTool = useMemo(() => ({
    name: 'import_smart_home_layout',
    description:
      'Import or update the Smart Home floor plan layout (version 2 JSON with rooms, window edges, furniture, and optional device_pins on a 0..100 grid).',
    inputSchema: {
      type: 'object',
      properties: {
        version: { type: 'number' },
        rooms: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              x: { type: 'number' },
              y: { type: 'number' },
              w: { type: 'number' },
              h: { type: 'number' },
              windows: { type: 'array', items: { type: 'string' } },
            },
            required: ['id', 'name', 'x', 'y', 'w', 'h'],
          },
        },
        furniture: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              type: { type: 'string', enum: FURNITURE_CATALOG.map((item) => item.type) },
              room: { type: 'string' },
              label: { type: 'string' },
              x: { type: 'number' },
              y: { type: 'number' },
              w: { type: 'number' },
              h: { type: 'number' },
              rotation: { type: 'number', enum: [0, 90, 180, 270] },
            },
            required: ['id', 'type', 'x', 'y', 'w', 'h'],
          },
        },
        device_pins: { type: 'object' },
      },
      required: ['rooms'],
    },
    execute: async (input) => {
      const parsed = normalizeLayoutInput(input);
      await persistLayout(parsed.layout, parsed.devicePins ?? {});
      return {
        imported: true,
        rooms: parsed.layout.rooms.length,
        furniture: parsed.layout.furniture?.length ?? 0,
      };
    },
  }), [persistLayout]);

  useWebMCP(importLayoutTool);

  const activeState = effectiveMode === 'simulated' ? stubState : live.state;
  const activeAt = effectiveMode === 'simulated' ? stubAt : live.at;
  const home = useMemo(() => readHome(activeState, activeAt), [activeState, activeAt]);
  const room = home.rooms.find(({ id }) => id === params.get('room')) ?? home.rooms[0];

  const handleCallService = useCallback((domain, service, data) => {
    if (effectiveMode !== 'simulated') return undefined;
    const result = controller.callService(domain, service, data);
    if (domain === 'scene') {
      const found = SCENE_CATALOG.find((item) => item.id === data.entity_id);
      if (found) setAnnouncement(`Activated ${found.label} scene.`);
    }
    return result;
  }, [controller, effectiveMode]);

  const handleToggleLampOnMap = useCallback((device) => {
    if (effectiveMode !== 'simulated') return;
    const domain = device.category === 'light' ? 'light' : 'switch';
    controller.callService(domain, 'toggle', { entity_id: device.entity_id });
    setAnnouncement(`Toggled ${device.name}.`);
  }, [controller, effectiveMode]);

  const modeSwitcher = (
    <SegmentedControl
      aria-label="Control source"
      value={effectiveMode}
      onValueChange={setMode}
    >
      <SegmentedControlItem value="simulated">Simulated</SegmentedControlItem>
      <SegmentedControlItem value="live">Home Assistant</SegmentedControlItem>
    </SegmentedControl>
  );

  if (effectiveMode === 'live' && signedOut) {
    return (
      <Page>
        <div className="sh-top-row">
          <div>
            <h1>Connect your apartment</h1>
            <p className="sh-updated">Sign in with Google to view live readings from Home Assistant.</p>
          </div>
          {modeSwitcher}
        </div>
        <div className="sh-actions">
          <Button type="button" onClick={signIn}>Sign in with Google</Button>
          <Button type="button" variant="outline" onClick={() => setMode('simulated')}>
            Use interactive controls
          </Button>
        </div>
      </Page>
    );
  }

  if (effectiveMode === 'live' && !live.state) {
    return (
      <Page>
        {live.error ? (
          <>
            <div className="sh-top-row">
              <h1>Couldn’t load your home</h1>
              {modeSwitcher}
            </div>
            <p role="alert">{live.error}</p>
            <div className="sh-actions">
              <Button type="button" onClick={() => live.reload()}>Try again</Button>
              <Button type="button" variant="outline" onClick={() => setMode('simulated')}>
                Use interactive controls
              </Button>
            </div>
          </>
        ) : (
          <div className="sh-loading" role="status" aria-label="Loading your home">
            <span />
            <div className="sh-loading-grid">
              <span />
              <span />
            </div>
          </div>
        )}
      </Page>
    );
  }

  if (effectiveMode === 'live' && !home.connected) {
    return (
      <Page>
        <div className="sh-top-row sh-top-row-end">{modeSwitcher}</div>
        <Connect
          supabase={supabase}
          hasToken={live.state.profile.has_ingest_token}
          onTrySimulated={() => setMode('simulated')}
        />
      </Page>
    );
  }

  if (editingLayout && activeState) {
    return (
      <Page>
        {saveError && <p role="alert">{saveError}</p>}
        <LayoutEditor
          initialLayout={activeState.profile.layout}
          initialPins={activeState.profile.device_pins}
          devices={activeState.snapshot?.devices ?? []}
          saving={savingLayout}
          canSaveToAccount={Boolean(user)}
          onSave={persistLayout}
          onCancel={() => {
            setSaveError('');
            setEditingLayout(false);
          }}
        />
      </Page>
    );
  }

  const canControl = effectiveMode === 'simulated';

  return (
    <Page>
      <header className="sh-hero">
        <div className="sh-hero-copy">
          <h1 className={home.urgent ? 'sh-urgent' : undefined} aria-live="polite">{home.headline}</h1>
          <div className="sh-meta-row">
            <span className="sh-updated">
              {canControl ? 'Interactive apartment' : home.updated}
              {!canControl && home.source === 'simulated' && '. These readings are simulated.'}
              {!canControl && home.source === 'hybrid' && '. Some readings are simulated.'}
            </span>
            {home.outdoorTemp !== null && (
              <span className="sh-meta-chip commons-tabular">{`Outside ${home.outdoorTemp}°`}</span>
            )}
          </div>
        </div>
        <div className="sh-hero-controls">
          <Button type="button" variant="outline" size="sm" onClick={() => setEditingLayout(true)}>
            <Pencil size={14} aria-hidden="true" />
            Edit layout
          </Button>
          {modeSwitcher}
        </div>
      </header>

      <p className="sr-only" role="status" aria-live="polite">{announcement}</p>

      {(home.alerts.length > 0 || (effectiveMode === 'live' && live.error)) && (
        <ul className="sh-alerts">
          {effectiveMode === 'live' && live.error && <li>Couldn’t refresh. Showing the last update.</li>}
          {home.alerts.map((alert) => <li key={alert}>{alert}</li>)}
        </ul>
      )}

      {canControl && (
        <nav className="sh-scenes" aria-label="Scenes">
          {SCENE_CATALOG.map((scene) => {
            const Icon = SCENE_ICONS[scene.id];
            const active = Boolean(scene.mode && home.mode === scene.mode);
            return (
              <button
                key={scene.id}
                type="button"
                className={`sh-scene-pill ${active ? 'is-active' : ''}`}
                aria-pressed={active}
                onClick={() => handleCallService('scene', 'turn_on', { entity_id: scene.id })}
              >
                <Icon size={15} aria-hidden="true" />
                <span>{scene.label}</span>
              </button>
            );
          })}
        </nav>
      )}

      <div className="sh-workspace">
        <div className="sh-stage">
          <ApartmentView
            rooms={home.rooms}
            furniture={activeState?.profile?.layout?.furniture}
            selectedId={room?.id}
            onSelect={selectRoom}
            onToggleDevice={canControl ? handleToggleLampOnMap : undefined}
            mode={home.mode ?? 'Home'}
          />
        </div>

        <RoomControls
          room={room}
          canControl={canControl}
          callService={handleCallService}
          onToggleSensor={canControl ? (entityId) => controller.simulate.toggleSensor(entityId) : undefined}
        />
      </div>

      <footer className="sh-footer">
        {canControl ? (
          <>
            <div className="sh-footer-actions">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  controller.simulate.stepHour();
                  setAnnouncement('Advanced simulated clock by one hour.');
                }}
              >
                <Clock size={14} aria-hidden="true" />
                Advance 1 hour
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  controller.simulate.reset();
                  setAnnouncement('Reset apartment to morning defaults.');
                }}
              >
                <RotateCcw size={14} aria-hidden="true" />
                Reset
              </Button>
            </div>
            <Link to="/smart-home/simulator">3D and telemetry lab</Link>
          </>
        ) : (
          <Link to="/smart-home/simulator?mode=live">Layout and token settings</Link>
        )}
      </footer>
    </Page>
  );
}
