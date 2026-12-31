import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@ui-sdk/react/button';
import { Camera, Download, FolderOpen, Layers, LogIn, Moon, Scale, Sliders, Sun, User } from 'lucide-react';
import { STARTER_RECIPES, fingerprintRecipe, type RecipeV1 } from '../../src/core/recipeV1.ts';
import { colorfulBridge } from './bridge.ts';
import type { SessionInfo, StoredRecipe } from './bridgeTypes.ts';
import { StudioPreview } from './components/StudioPreview.tsx';
import { RecipeEditor } from './components/RecipeEditor.tsx';
import { ExportView } from './components/ExportView.tsx';
import { LocalCameraPanel, LocalCullPanel } from './components/LocalPanels.tsx';

const LibraryView = lazy(() => import('./components/LibraryView.tsx').then(module => ({ default: module.LibraryView })));
const BlindAbPanel = lazy(() => import('./components/BlindAbPanel.tsx').then(module => ({ default: module.BlindAbPanel })));

type StudioView = 'library' | 'studio' | 'blind' | 'export' | 'cull' | 'camera';

function readInitialView(isLocal: boolean): StudioView {
  const param = new URLSearchParams(window.location.search).get('view');
  if (param === 'library' || param === 'studio' || param === 'blind' || param === 'export') return param;
  if (isLocal && (param === 'cull' || param === 'camera')) return param;
  return 'studio';
}

function buildStudioUrl(
  baseHref: string,
  view: StudioView,
  isBlindVoting: boolean,
  draftId: string,
  pendingShared: { token: string; draftId: string | null } | null,
): URL {
  const url = new URL(baseHref);
  if (view === 'blind' || isBlindVoting) {
    const clean = new URL(url.pathname, url.origin);
    clean.searchParams.set('view', 'blind');
    return clean;
  }
  url.searchParams.set('view', view);
  if (pendingShared && (pendingShared.draftId === null || pendingShared.draftId === draftId)) {
    url.searchParams.set('shared', pendingShared.token);
    url.searchParams.delete('recipe');
  } else {
    url.searchParams.delete('shared');
    url.searchParams.set('recipe', draftId);
  }
  return url;
}

function buildCommonsLoginUrl(
  view: StudioView,
  isBlindVoting: boolean,
  draftId: string,
  pendingShared: { token: string; draftId: string | null } | null,
): string {
  const url = buildStudioUrl(window.location.href, view, isBlindVoting, draftId, pendingShared);
  const returnTo = `${url.pathname}${url.search}${url.hash}`;
  return `/_commons/login?return_to=${encodeURIComponent(returnTo)}`;
}

function initialStarterRecords(): StoredRecipe[] {
  const now = '2026-01-01T00:00:00.000Z';
  return STARTER_RECIPES.map((recipe) => ({
    id: recipe.id,
    recipe,
    fingerprint: fingerprintRecipe(recipe),
    source: 'starter',
    revisionCount: 1,
    shareToken: null,
    createdAt: now,
    updatedAt: now,
  }));
}

export function App() {
  const isLocal = colorfulBridge.mode === 'local';
  const [view, setView] = useState<StudioView>(() => readInitialView(isLocal));
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [session, setSession] = useState<SessionInfo>({
    mode: colorfulBridge.mode,
    signedIn: isLocal,
    userId: isLocal ? 'local-loopback' : null,
    role: isLocal ? 'local' : 'public',
  });
  const [recipes, setRecipes] = useState<readonly StoredRecipe[]>(() => initialStarterRecords());
  const [draft, setDraft] = useState<RecipeV1>(STARTER_RECIPES[0]);
  const draftRef = useRef<RecipeV1>(draft);
  draftRef.current = draft;
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; isError?: boolean } | null>(null);
  const [isBlindVoting, setIsBlindVoting] = useState(false);

  useEffect(() => {
    if (view !== 'blind' && isBlindVoting) {
      setIsBlindVoting(false);
    }
  }, [view, isBlindVoting]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const initialParams = useRef<URLSearchParams | null>(new URLSearchParams(window.location.search));
  const [loaded, setLoaded] = useState(false);
  const [pendingShared, setPendingShared] = useState<{ token: string; draftId: string | null } | null>(() => {
    const token = new URLSearchParams(window.location.search).get('shared');
    return token ? { token, draftId: null } : null;
  });
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!loaded) return;
    const url = buildStudioUrl(window.location.href, view, view === 'blind' && isBlindVoting, draft.id, pendingShared);
    window.history.replaceState(window.history.state, '', url);
  }, [loaded, view, isBlindVoting, draft.id, pendingShared]);

  useEffect(() => {
    let active = true;
    async function bootstrap() {
      const sessionInfo = await colorfulBridge.getSession();
      if (!active) return;
      setSession(sessionInfo);
      let warning: string | null = null;
      const list = await colorfulBridge.listRecipes(message => { warning = message; });
      if (!active) return;
      setLibraryError(warning);
      setRecipes(list);
      const params = initialParams.current;
      const sharedToken = params?.get('shared');
      if (sharedToken) {
        try {
          const shared = await colorfulBridge.loadSharedRecipe(sharedToken);
          if (!active) return;
          if (shared) {
            if (draftRef.current === STARTER_RECIPES[0]) {
              const copy = { ...shared.recipe, id: `recipe-${crypto.randomUUID()}` };
              setDraft(copy);
              setPendingShared({ token: sharedToken, draftId: copy.id });
              setView('studio');
              setNotice({ text: `Opened a private copy of “${shared.recipe.name}”. Save it to add to your library.` });
            } else {
              setPendingShared(null);
              setNotice({ text: 'Shared recipe not opened because you already changed the active recipe.' });
            }
          } else {
            setPendingShared(null);
            setNotice({ text: 'Shared recipe not found or revoked.', isError: true });
          }
        } catch (error) {
          if (!active) return;
          setNotice({
            text: error instanceof Error ? `${error.message} Reload to retry.` : 'Could not load shared recipe. Reload to retry.',
            isError: true,
          });
        }
      } else if (params) {
        const match = list.find(item => item.id === params.get('recipe'));
        if (match) setDraft(current => current === STARTER_RECIPES[0] ? match.recipe : current);
      }
      initialParams.current = null;
      setLoaded(true);
    }

    void bootstrap().catch(error => {
      if (active) setLibraryError(error instanceof Error ? error.message : 'Unable to load recipes.');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [attempt]);

  const notify = (text: string, isError = false) => {
    setNotice({ text, isError });
  };

  const activeSavedRecord = useMemo(
    () => recipes.find((item) => item.id === draft.id && item.source !== 'starter') ?? null,
    [recipes, draft.id],
  );

  const handleSave = async () => {
    setSaving(true);
    try {
      const idToSave = draft.id.startsWith('starter-')
        ? `recipe-${crypto.randomUUID().slice(0, 8)}`
        : draft.id;
      const toSave: RecipeV1 = { ...draft, id: idToSave };
      const saved = await colorfulBridge.saveRecipe(toSave);
      setPendingShared(null);
      setDraft(saved.recipe);
      setRecipes((prev) => [saved, ...prev.filter((item) => item.id !== saved.id)]);
      notify(`Saved "${saved.recipe.name}" (${saved.fingerprint}).`);
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Save failed.', true);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveTranslated = async (translated: RecipeV1) => {
    setSaving(true);
    try {
      const saved = await colorfulBridge.saveRecipe(translated, `Translated from ${draft.camera}`);
      setDraft(saved.recipe);
      setRecipes((prev) => [saved, ...prev.filter((item) => item.id !== saved.id)]);
      notify(`Saved translated recipe "${saved.recipe.name}" (${saved.fingerprint}).`);
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Save failed.', true);
    } finally {
      setSaving(false);
    }
  };

  const handleImportRecipe = async (recipe: RecipeV1) => {
    if (!session.signedIn) {
      setDraft(recipe);
      setView('studio');
      notify(`Loaded "${recipe.name}" in Studio. Sign in to save to your private library.`);
      return;
    }
    const saved = await colorfulBridge.saveRecipe(recipe, 'Imported recipe');
    setRecipes(prev => [saved, ...prev.filter(item => item.id !== saved.id)]);
  };

  const handleDuplicate = (source: RecipeV1 = draft) => {
    const copy: RecipeV1 = {
      ...source,
      id: `recipe-${crypto.randomUUID().slice(0, 8)}`,
      name: `${source.name} Copy`.slice(0, 80),
    };
    setDraft(copy);
    setView('studio');
    notify(`Created editable copy "${copy.name}".`);
  };

  const handleDelete = async (record: StoredRecipe) => {
    try {
      await colorfulBridge.deleteRecipe(record.id);
      setRecipes((prev) => prev.filter((item) => item.id !== record.id));
      if (draft.id === record.id) {
        setDraft(STARTER_RECIPES[0]);
      }
      notify(`Deleted "${record.recipe.name}".`);
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Delete failed.', true);
    }
  };

  const updateShare = (id: string, shareToken: string | null) => {
    setRecipes(prev => prev.map(item => item.id === id ? { ...item, shareToken } : item));
  };

  const handleRevoke = async () => {
    if (!activeSavedRecord) return;
    try {
      await colorfulBridge.revokeShare(activeSavedRecord.id);
      updateShare(activeSavedRecord.id, null);
      notify('Share link revoked.');
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Could not revoke share.', true);
    }
  };

  const handleShare = async () => {
    if (!activeSavedRecord) return;
    try {
      const share = await colorfulBridge.shareRecipe(activeSavedRecord.id);
      updateShare(activeSavedRecord.id, share.token);
      await navigator.clipboard?.writeText(share.shareUrl).catch(() => {});
      notify(`Share link ready: ${share.shareUrl}`);
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Share failed.', true);
    }
  };

  const navItems: { id: StudioView; label: string; icon: React.ReactNode }[] = [
    { id: 'library', label: 'Library', icon: <Layers size={14} aria-hidden="true" /> },
    { id: 'studio', label: 'Studio', icon: <Sliders size={14} aria-hidden="true" /> },
    { id: 'blind', label: 'Blind A/B', icon: <Scale size={14} aria-hidden="true" /> },
    { id: 'export', label: 'Export', icon: <Download size={14} aria-hidden="true" /> },
  ];

  if (colorfulBridge.localCapabilities?.cull) {
    navItems.push({ id: 'cull', label: 'Cull', icon: <FolderOpen size={14} aria-hidden="true" /> });
  }
  if (colorfulBridge.localCapabilities?.camera) {
    navItems.push({ id: 'camera', label: 'Camera', icon: <Camera size={14} aria-hidden="true" /> });
  }

  return (
    <div className="cf-shell" data-bridge-mode={colorfulBridge.mode}>
      <header className="cf-header">
        <div className="cf-header-inner">
          <a
            href="?view=studio"
            className="cf-brand"
            onClick={(event) => {
              event.preventDefault();
              setView('studio');
            }}
          >
            <span className="cf-brand-mark" aria-hidden="true">
              <span style={{ background: '#C2560C' }} />
              <span style={{ background: '#1D4ED8' }} />
              <span style={{ background: '#0B7043' }} />
              <span style={{ background: '#A16207' }} />
            </span>
            <span className="cf-brand-title">Colorful</span>
          </a>

          <nav className="cf-nav" aria-label="Primary navigation">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className="cf-nav-tab"
                aria-current={view === item.id ? 'page' : undefined}
                onClick={() => setView(item.id)}
              >
                {item.icon}
                {item.label}
              </button>
            ))}
          </nav>

          <div className="cf-header-actions">
            <button
              type="button"
              className="cf-btn cf-btn-sm cf-btn-quiet"
              onClick={() => setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))}
              aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}
            >
              {theme === 'light' ? <Moon size={14} aria-hidden="true" /> : <Sun size={14} aria-hidden="true" />}
            </button>

            {isLocal ? (
              <span className="cf-badge cf-badge-info">Local 127.0.0.1</span>
            ) : session.signedIn ? (
              <span className="cf-badge">
                <User size={13} aria-hidden="true" />
                Commons
              </span>
            ) : (
              <a className="cf-btn cf-btn-sm" href={buildCommonsLoginUrl(view, view === 'blind' && isBlindVoting, draft.id, pendingShared)}>
                <LogIn size={14} aria-hidden="true" />
                Sign in
              </a>
            )}
          </div>
        </div>
      </header>

      <main className="cf-main">
        {!isBlindVoting && libraryError && (
          <div className="cf-status-banner is-error" role="alert">
            <span>Could not load the full library. {libraryError}</span>
            <Button className="cf-btn cf-btn-sm" disabled={loading} onClick={() => {
              setLoading(true);
              setAttempt(previous => previous + 1);
            }}>
              {loading ? 'Retrying…' : 'Retry'}
            </Button>
          </div>
        )}
        {!isBlindVoting && notice && (
          <div className={`cf-status-banner ${notice.isError ? 'is-error' : ''}`} role="status">
            <span>{notice.text}</span>
            <button
              type="button"
              className="cf-btn cf-btn-sm cf-btn-quiet"
              onClick={() => setNotice(null)}
              aria-label="Dismiss notification"
            >
              Dismiss
            </button>
          </div>
        )}

        {view === 'studio' && (
          <div className="cf-studio-grid">
            <StudioPreview
              recipe={draft}
              onApplyExifRecipe={(next) => setDraft(next)}
              onNotify={(msg) => notify(msg)}
            />
            <RecipeEditor
              recipe={draft}
              libraryRecipes={recipes.map((item) => item.recipe)}
              signedIn={session.signedIn}
              canShare={!isLocal}
              saved={activeSavedRecord}
              onRevoke={handleRevoke}
              saving={saving}
              onChange={setDraft}
              onSave={() => void handleSave()}
              onSaveTranslated={(translated) => void handleSaveTranslated(translated)}
              onDuplicate={() => handleDuplicate(draft)}
              onShare={handleShare}
              onNotify={(msg) => notify(msg)}
            />
          </div>
        )}

        {view === 'blind' && (
          <Suspense fallback={<p role="status">Loading Blind A/B…</p>}>
            <BlindAbPanel
              recipes={recipes}
              onVotingActiveChange={(active) => {
                setIsBlindVoting(active);
                if (active) setNotice(null);
              }}
              onLoadRecipe={(winner) => {
                setPendingShared(null);
                setIsBlindVoting(false);
                setDraft(winner);
                setView('studio');
                notify(`Loaded Blind A/B winner "${winner.name}" into Studio.`);
              }}
              onNotify={(msg) => notify(msg)}
            />
          </Suspense>
        )}

        {view === 'library' && (
          <Suspense fallback={<p role="status">Loading library…</p>}>
            <LibraryView
              recipes={recipes}
              activeId={draft.id}
              signedIn={session.signedIn}
              onSelect={(record) => {
                setDraft(record.recipe);
                setView('studio');
              }}
              onDuplicate={(record) => handleDuplicate(record.recipe)}
              onDelete={(record) => void handleDelete(record)}
              onImportRecipe={handleImportRecipe}
              onImported={(first, count) => {
                setDraft(first);
                notify(`Imported ${count} recipe${count === 1 ? '' : 's'} into your library.`);
              }}
            />
          </Suspense>
        )}

        {view === 'export' && (
          <ExportView recipe={draft} onNotify={(msg) => notify(msg)} />
        )}

        {view === 'cull' && isLocal && (
          <LocalCullPanel bridge={colorfulBridge} recipe={draft} onNotify={(msg) => notify(msg)} />
        )}

        {view === 'camera' && isLocal && (
          <LocalCameraPanel bridge={colorfulBridge} recipe={draft} onNotify={(msg) => notify(msg)} />
        )}
      </main>
    </div>
  );
}
