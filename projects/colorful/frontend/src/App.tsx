import React, { useEffect, useMemo, useState } from 'react';
import { Camera, Download, FolderOpen, Layers, LogIn, Moon, Sliders, Sun, User } from 'lucide-react';
import { STARTER_RECIPES, fingerprintRecipe, type RecipeV1 } from '../../src/core/recipeV1.ts';
import { colorfulBridge } from './bridge.ts';
import type { SessionInfo, StoredRecipe } from './bridgeTypes.ts';
import { StudioPreview } from './components/StudioPreview.tsx';
import { RecipeEditor } from './components/RecipeEditor.tsx';
import { LibraryView } from './components/LibraryView.tsx';
import { ExportView } from './components/ExportView.tsx';
import { LocalCameraPanel, LocalCullPanel } from './components/LocalPanels.tsx';

type StudioView = 'library' | 'studio' | 'export' | 'cull' | 'camera';

function readInitialView(isLocal: boolean): StudioView {
  const param = new URLSearchParams(window.location.search).get('view');
  if (param === 'library' || param === 'studio' || param === 'export') return param;
  if (isLocal && (param === 'cull' || param === 'camera')) return param;
  return 'studio';
}

function buildCommonsLoginUrl(): string {
  const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;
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
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; isError?: boolean } | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.set('view', view);
    url.searchParams.set('recipe', draft.id);
    window.history.replaceState(null, '', url.toString());
  }, [view, draft.id]);

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams(window.location.search);
    const sharedToken = params.get('shared');
    const requestedId = params.get('recipe');

    async function bootstrap() {
      const [sessionInfo, list] = await Promise.all([
        colorfulBridge.getSession(),
        colorfulBridge.listRecipes(),
      ]);
      if (!active) return;
      setSession(sessionInfo);
      if (list.length > 0) {
        setRecipes(list);
      }

      if (sharedToken) {
        const shared = await colorfulBridge.loadSharedRecipe(sharedToken);
        if (active && shared) {
          setDraft(shared.recipe);
          setView('studio');
          setNotice({ text: `Loaded shared recipe "${shared.recipe.name}".` });
          return;
        }
      }

      if (requestedId) {
        const match = list.find((item) => item.id === requestedId);
        if (match) {
          setDraft(match.recipe);
        }
      }
    }

    void bootstrap();
    return () => {
      active = false;
    };
  }, []);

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

  const handleImportRecipes = async (incoming: readonly RecipeV1[]) => {
    if (incoming.length === 0) return;
    if (!session.signedIn) {
      setDraft(incoming[0]);
      setView('studio');
      notify(`Loaded "${incoming[0].name}" in Studio. Sign in to save to your private library.`);
      return;
    }
    const savedList: StoredRecipe[] = [];
    for (const item of incoming) {
      const saved = await colorfulBridge.saveRecipe(item, 'Imported recipe');
      savedList.push(saved);
    }
    const savedIds = new Set(savedList.map((s) => s.id));
    setRecipes((prev) => [...savedList, ...prev.filter((r) => !savedIds.has(r.id))]);
    setDraft(savedList[0].recipe);
    notify(`Imported ${savedList.length} recipe${savedList.length === 1 ? '' : 's'} into your private library.`);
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

  const handleShare = async () => {
    if (!activeSavedRecord) return;
    try {
      const share = await colorfulBridge.shareRecipe(activeSavedRecord.id);
      await navigator.clipboard?.writeText(share.shareUrl).catch(() => {});
      notify(`Share link ready: ${share.shareUrl}`);
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Share failed.', true);
    }
  };

  const navItems: { id: StudioView; label: string; icon: React.ReactNode }[] = [
    { id: 'library', label: 'Library', icon: <Layers size={14} aria-hidden="true" /> },
    { id: 'studio', label: 'Studio', icon: <Sliders size={14} aria-hidden="true" /> },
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
              <a className="cf-btn cf-btn-sm" href={buildCommonsLoginUrl()}>
                <LogIn size={14} aria-hidden="true" />
                Sign in
              </a>
            )}
          </div>
        </div>
      </header>

      <main className="cf-main">
        {notice && (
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
            <StudioPreview recipe={draft} onNotify={(msg) => notify(msg)} />
            <RecipeEditor
              recipe={draft}
              signedIn={session.signedIn}
              canShare={!isLocal}
              isSaved={activeSavedRecord !== null}
              saving={saving}
              onChange={setDraft}
              onSave={() => void handleSave()}
              onSaveTranslated={(translated) => void handleSaveTranslated(translated)}
              onDuplicate={() => handleDuplicate(draft)}
              onShare={() => void handleShare()}
              onNotify={(msg) => notify(msg)}
            />
          </div>
        )}

        {view === 'library' && (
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
            onImportRecipes={handleImportRecipes}
          />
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
