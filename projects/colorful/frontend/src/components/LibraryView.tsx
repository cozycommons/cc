import React, { useMemo, useRef, useState } from 'react';
import { Button } from '@ui-sdk/react/button';
import { Dialog, DialogBackdrop, DialogContent, DialogTitle, DialogTrigger } from '@ui-sdk/react/dialog';
import { CopyPlus, FileUp, Trash2, Upload, X } from 'lucide-react';
import { CAMERAS, CAMERA_LIST, fingerprintRecipe, type CameraId, type RecipeV1 } from '../../../src/core/recipeV1.ts';
import { sampleRecipeSwatchStrip } from '../../../src/core/lut.ts';
import { formatWbShiftText } from '../../../src/core/exporters.ts';
import { describeTaste } from '../../../src/core/taste.ts';
import { importRecipesFromText, type ImportedRecipeEntry } from '../../../src/core/importer.ts';
import type { StoredRecipe } from '../bridgeTypes.ts';

interface LibraryViewProps {
  readonly recipes: readonly StoredRecipe[];
  readonly activeId: string;
  readonly signedIn: boolean;
  readonly onSelect: (record: StoredRecipe) => void;
  readonly onDuplicate: (record: StoredRecipe) => void;
  readonly onDelete: (record: StoredRecipe) => void;
  readonly onImportRecipe: (recipe: RecipeV1) => Promise<void>;
  readonly onImported: (first: RecipeV1, count: number) => void;
}

export function LibraryView({
  recipes,
  activeId,
  signedIn,
  onSelect,
  onDuplicate,
  onDelete,
  onImportRecipe,
  onImported,
}: LibraryViewProps) {
  const [cameraFilter, setCameraFilter] = useState<'all' | CameraId>('all');
  const [importOpen, setImportOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [droppedEntries, setDroppedEntries] = useState<readonly ImportedRecipeEntry[]>([]);
  const [dropErrors, setDropErrors] = useState<readonly string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [importing, setImporting] = useState(false);
  const [failure, setFailure] = useState<{
    batch: readonly ImportedRecipeEntry[];
    saved: number;
    message: string;
  } | null>(null);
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

  const remaining = failure ? failure.batch.slice(failure.saved) : combinedEntries;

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
    setFailure(null);
    setPasteText('');
    setDroppedEntries([]);
    setDropErrors([]);
    setDragOver(false);
    setImportOpen(false);
  };

  const importLabel = !signedIn
    ? 'Open in Studio'
    : failure
      ? `Retry remaining (${remaining.length})`
      : remaining.length ? `Import ${remaining.length} to Library` : 'Import to Library';

  const handleConfirmImport = async () => {
    if (!remaining.length || importing) return;
    const batch = failure?.batch ?? combinedEntries;
    let saved = failure?.saved ?? 0;
    setImporting(true);
    try {
      if (!signedIn) {
        await onImportRecipe(batch[0].recipe);
      } else {
        for (const entry of remaining) {
          await onImportRecipe(entry.recipe);
          saved++;
        }
        onImported(batch[0].recipe, saved);
      }
      resetImportModal();
    } catch (error) {
      setFailure({ batch, saved, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setImporting(false);
    }
  };

  return (
    <Dialog open={importOpen} onOpenChange={(open, details) => {
      if (importing) return details.cancel();
      if (open) setImportOpen(true);
      else resetImportModal();
    }}>
      <section aria-label="Recipe library">
        <div className="cf-page-head">
          <div className="cf-toolbar-group">
            <h1 className="cf-page-title">Library</h1>
            <DialogTrigger className="cf-btn cf-btn-sm cf-btn-primary">
              <Upload size={14} aria-hidden="true" />
              Import recipes
            </DialogTrigger>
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

                <div>
                  <span className="cf-badge cf-badge-info">{describeTaste(item.recipe)}</span>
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
      </section>
      <DialogBackdrop className="cf-modal-backdrop" />
      <DialogContent className="cf-card cf-modal-panel">
        <div className="cf-card-head">
          <div>
            <DialogTitle className="cf-card-name">
              Import recipes
            </DialogTitle>
            <p className="cf-muted-copy" style={{ margin: '4px 0 0 0' }}>
              Accepts <code>colorful.recipe.v1</code> JSON (single or bundle), <code>.toml</code> recipe files,
              pasted <code>Label: value</code> web recipes (Fuji X / Ricoh GR), or GRKit <code>RECIPES.TXT</code>.
            </p>
          </div>
          <button
            type="button"
            className="cf-btn cf-btn-sm cf-btn-quiet"
            onClick={resetImportModal}
            disabled={importing}
            aria-label="Close import dialog"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {!failure && (
          <>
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
                if (!importing && event.dataTransfer.files.length > 0) {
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
                  disabled={importing}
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
                disabled={importing}
                value={pasteText}
                onChange={(event) => setPasteText(event.target.value)}
              />
            </div>
          </>
        )}
        {failure && (
          <div className="cf-compat-box is-error" role="alert">
            Saved {failure.saved} of {failure.batch.length}. Could not save “{remaining[0].recipe.name}”. {failure.message}
          </div>
        )}
        {combinedErrors.length > 0 && (
          <div className="cf-compat-box is-error" role="alert">
            <ul>
              {combinedErrors.map((err, idx) => (
                <li key={`${err}-${idx}`}>{err}</li>
              ))}
            </ul>
          </div>
        )}

        {remaining.length > 0 && (
          <div className="cf-import-preview">
            <div className="cf-card-head">
              <span className="cf-section-title" style={{ margin: 0 }}>
                Ready to import ({remaining.length})
              </span>
              {!failure && droppedEntries.length > 0 && (
                <button
                  type="button"
                  className="cf-btn cf-btn-sm cf-btn-quiet"
                  disabled={importing}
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
                {remaining.map((entry, idx) => (
                  <tr key={`${entry.recipe.id}-${idx}`}>
                    <td>
                      <strong>{entry.recipe.name}</strong> · {CAMERAS[entry.recipe.camera].shortLabel} ·{' '}
                      {entry.recipe.look.effect}
                      {entry.warnings.map(warning => (
                        <div className="cf-compat-box" key={warning}>{warning}</div>
                      ))}
                      {entry.skipped.map(field => (
                        <div className="cf-compat-box" key={field}>Skipped {field}</div>
                      ))}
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
              ? 'Save to your private library.'
              : 'Sign in to save to your private library, or import 1 recipe to open in Studio.'}
          </span>
          <div className="cf-toolbar-group">
            <button type="button" className="cf-btn cf-btn-sm" disabled={importing} onClick={resetImportModal}>
              Cancel
            </button>
            <Button
              className="cf-btn cf-btn-sm cf-btn-primary"
              disabled={remaining.length === 0 || importing}
              onClick={handleConfirmImport}
            >
              <Upload size={14} aria-hidden="true" />
              {importing ? 'Importing…' : importLabel}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
