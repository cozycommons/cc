import React, { useMemo, useRef, useState } from 'react';
import { CopyPlus, FileUp, Trash2, Upload, X } from 'lucide-react';
import { CAMERAS, CAMERA_LIST, fingerprintRecipe, type CameraId, type RecipeV1 } from '../../../src/core/recipeV1.ts';
import { sampleRecipeSwatchStrip } from '../../../src/core/lut.ts';
import { formatWbShiftText } from '../../../src/core/exporters.ts';
import { importRecipesFromText, type ImportedRecipeEntry } from '../../../src/core/importer.ts';
import type { StoredRecipe } from '../bridgeTypes.ts';

interface LibraryViewProps {
  readonly recipes: readonly StoredRecipe[];
  readonly activeId: string;
  readonly signedIn: boolean;
  readonly onSelect: (record: StoredRecipe) => void;
  readonly onDuplicate: (record: StoredRecipe) => void;
  readonly onDelete: (record: StoredRecipe) => void;
  readonly onImportRecipes: (recipes: readonly RecipeV1[]) => Promise<void>;
}

export function LibraryView({
  recipes,
  activeId,
  signedIn,
  onSelect,
  onDuplicate,
  onDelete,
  onImportRecipes,
}: LibraryViewProps) {
  const [cameraFilter, setCameraFilter] = useState<'all' | CameraId>('all');
  const [importOpen, setImportOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [droppedEntries, setDroppedEntries] = useState<readonly ImportedRecipeEntry[]>([]);
  const [dropErrors, setDropErrors] = useState<readonly string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const filtered = useMemo(
    () => (cameraFilter === 'all' ? recipes : recipes.filter((r) => r.recipe.camera === cameraFilter)),
    [recipes, cameraFilter],
  );

  const pastedResult = useMemo(() => {
    if (!pasteText.trim()) return { entries: [], errors: [] };
    return importRecipesFromText(pasteText);
  }, [pasteText]);

  const combinedEntries = useMemo(
    () => [...droppedEntries, ...pastedResult.entries],
    [droppedEntries, pastedResult.entries],
  );
  const combinedErrors = useMemo(
    () => [...dropErrors, ...pastedResult.errors],
    [dropErrors, pastedResult.errors],
  );

  const ingestFiles = async (files: FileList | readonly File[]) => {
    const nextEntries: ImportedRecipeEntry[] = [];
    const nextErrors: string[] = [];
    for (const file of Array.from(files)) {
      try {
        const text = await file.text();
        const parsed = importRecipesFromText(text, file.name);
        nextEntries.push(...parsed.entries);
        for (const err of parsed.errors) {
          nextErrors.push(`${file.name}: ${err}`);
        }
      } catch (error) {
        nextErrors.push(`${file.name}: ${error instanceof Error ? error.message : 'Could not read file'}`);
      }
    }
    setDroppedEntries((prev) => [...prev, ...nextEntries]);
    setDropErrors((prev) => [...prev, ...nextErrors]);
  };

  const resetImportModal = () => {
    setPasteText('');
    setDroppedEntries([]);
    setDropErrors([]);
    setDragOver(false);
    setImportOpen(false);
  };

  const handleConfirmImport = async () => {
    if (combinedEntries.length === 0) return;
    setImporting(true);
    try {
      await onImportRecipes(combinedEntries.map((e) => e.recipe));
      resetImportModal();
    } finally {
      setImporting(false);
    }
  };

  return (
    <section aria-label="Recipe library">
      <div className="cf-page-head">
        <div className="cf-toolbar-group">
          <h1 className="cf-page-title">Library</h1>
          <button
            type="button"
            className="cf-btn cf-btn-sm cf-btn-primary"
            onClick={() => setImportOpen(true)}
          >
            <Upload size={14} aria-hidden="true" />
            Import recipes
          </button>
        </div>

        <div className="cf-filter-row" role="group" aria-label="Filter by camera">
          <button
            type="button"
            className="cf-camera-btn"
            style={{ padding: '0 12px' }}
            aria-pressed={cameraFilter === 'all'}
            onClick={() => setCameraFilter('all')}
          >
            All
          </button>
          {CAMERA_LIST.map((cam) => (
            <button
              key={cam.id}
              type="button"
              className="cf-camera-btn"
              style={{ padding: '0 12px' }}
              aria-pressed={cameraFilter === cam.id}
              onClick={() => setCameraFilter(cam.id)}
            >
              {cam.shortLabel}
            </button>
          ))}
        </div>
      </div>

      <div className="cf-library-grid">
        {filtered.map((item) => {
          const cam = CAMERAS[item.recipe.camera];
          const swatches = sampleRecipeSwatchStrip(item.recipe);
          const isSelected = item.id === activeId;
          return (
            <article
              key={item.id}
              className={`cf-card cf-recipe-card ${isSelected ? 'is-selected' : ''}`}
              onClick={() => onSelect(item)}
              role="button"
              tabIndex={0}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onSelect(item);
                }
              }}
            >
              <div className="cf-swatch-strip" aria-hidden="true">
                {swatches.map((hex, index) => (
                  <div key={`${item.id}-${index}`} style={{ backgroundColor: hex }} />
                ))}
              </div>

              <div className="cf-card-head">
                <h2 className="cf-card-name">{item.recipe.name}</h2>
                <span className="cf-badge">{cam.shortLabel}</span>
              </div>

              <div className="cf-card-meta">
                <span>{item.recipe.look.effect}</span>
                <span>
                  {item.recipe.wb.mode} {formatWbShiftText(item.recipe)}
                </span>
              </div>

              <div className="cf-card-footer">
                <span className="cf-mono cf-slider-val">{item.fingerprint}</span>
                <div className="cf-toolbar-group" onClick={(event) => event.stopPropagation()}>
                  <button
                    type="button"
                    className="cf-btn cf-btn-sm cf-btn-quiet"
                    onClick={() => onDuplicate(item)}
                    aria-label={`Duplicate ${item.recipe.name}`}
                  >
                    <CopyPlus size={14} aria-hidden="true" />
                  </button>
                  {item.source !== 'starter' && (
                    <button
                      type="button"
                      className="cf-btn cf-btn-sm cf-btn-danger"
                      data-agent-confirm={`Delete recipe "${item.recipe.name}"?`}
                      onClick={() => {
                        if (window.confirm(`Delete recipe "${item.recipe.name}"?`)) {
                          onDelete(item);
                        }
                      }}
                      aria-label={`Delete ${item.recipe.name}`}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
            </article>
          );
        })}
      </div>

      {importOpen && (
        <div
          className="cf-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cf-import-title"
          onClick={resetImportModal}
        >
          <div className="cf-card cf-modal-panel" onClick={(event) => event.stopPropagation()}>
            <div className="cf-card-head">
              <div>
                <h2 id="cf-import-title" className="cf-card-name">
                  Import Recipes to Your Private Library
                </h2>
                <p className="cf-muted-copy" style={{ margin: '4px 0 0 0' }}>
                  Accepts <code>colorful.recipe.v1</code> JSON (single or bundle), <code>.toml</code> recipe files,
                  pasted <code>Label: value</code> web recipes (Fuji X / Ricoh GR), or GRKit <code>RECIPES.TXT</code>.
                </p>
              </div>
              <button
                type="button"
                className="cf-btn cf-btn-sm cf-btn-quiet"
                onClick={resetImportModal}
                aria-label="Close import dialog"
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>

            <div
              className={`cf-dropzone ${dragOver ? 'is-dragover' : ''}`}
              onDragOver={(event) => {
                event.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(event) => {
                event.preventDefault();
                setDragOver(false);
                if (event.dataTransfer.files.length > 0) {
                  void ingestFiles(event.dataTransfer.files);
                }
              }}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,.toml,.txt,application/json,text/plain"
                multiple
                hidden
                onChange={(event) => {
                  if (event.target.files && event.target.files.length > 0) {
                    void ingestFiles(event.target.files);
                  }
                  event.target.value = '';
                }}
              />
              <FileUp size={20} aria-hidden="true" />
              <div>
                <strong>Drop .toml / .json / .txt files here</strong> for bulk import, or{' '}
                <button
                  type="button"
                  className="cf-link-btn"
                  onClick={() => fileInputRef.current?.click()}
                >
                  browse files
                </button>
              </div>
            </div>

            <div className="cf-field">
              <label className="cf-label" htmlFor="cf-import-paste">
                Or paste recipe text / JSON / TOML
              </label>
              <textarea
                id="cf-import-paste"
                className="cf-input cf-mono"
                rows={7}
                placeholder={`Film Simulation: Classic Chrome\nWhite Balance: 5200K, +2 Red & -4 Blue\nHighlight: -1\nShadow: +1\nColor: -1\nGrain Effect: Weak, Small`}
                value={pasteText}
                onChange={(event) => setPasteText(event.target.value)}
              />
            </div>

            {combinedErrors.length > 0 && (
              <div className="cf-compat-box is-error" role="status">
                <ul>
                  {combinedErrors.map((err, idx) => (
                    <li key={`${err}-${idx}`}>{err}</li>
                  ))}
                </ul>
              </div>
            )}

            {combinedEntries.length > 0 && (
              <div className="cf-import-preview">
                <div className="cf-card-head">
                  <span className="cf-section-title" style={{ margin: 0 }}>
                    Ready to import ({combinedEntries.length})
                  </span>
                  {droppedEntries.length > 0 && (
                    <button
                      type="button"
                      className="cf-btn cf-btn-sm cf-btn-quiet"
                      onClick={() => {
                        setDroppedEntries([]);
                        setDropErrors([]);
                      }}
                    >
                      Clear files
                    </button>
                  )}
                </div>
                <table className="cf-menu-table">
                  <tbody>
                    {combinedEntries.map((entry, idx) => (
                      <tr key={`${entry.recipe.id}-${idx}`}>
                        <td>
                          <strong>{entry.recipe.name}</strong> · {CAMERAS[entry.recipe.camera].shortLabel} ·{' '}
                          {entry.recipe.look.effect}
                        </td>
                        <td>{fingerprintRecipe(entry.recipe)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="cf-editor-actions" style={{ justifyContent: 'space-between' }}>
              <span className="cf-muted-copy">
                {signedIn
                  ? 'Saved privately to your Cozy Commons account.'
                  : 'Sign in to save to your private library, or import 1 recipe to open in Studio.'}
              </span>
              <div className="cf-toolbar-group">
                <button type="button" className="cf-btn cf-btn-sm" onClick={resetImportModal}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="cf-btn cf-btn-sm cf-btn-primary"
                  disabled={combinedEntries.length === 0 || importing}
                  onClick={() => void handleConfirmImport()}
                >
                  <Upload size={14} aria-hidden="true" />
                  {importing
                    ? 'Importing...'
                    : signedIn
                      ? `Import ${combinedEntries.length || ''} to Library`
                      : 'Open in Studio'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
