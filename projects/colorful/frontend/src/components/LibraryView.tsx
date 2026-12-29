import React, { useMemo, useState } from 'react';
import { CopyPlus, Trash2 } from 'lucide-react';
import { CAMERAS, CAMERA_LIST, type CameraId } from '../../../src/core/recipeV1.ts';
import { sampleRecipeSwatchStrip } from '../../../src/core/lut.ts';
import { formatWbShiftText } from '../../../src/core/exporters.ts';
import type { StoredRecipe } from '../bridgeTypes.ts';

interface LibraryViewProps {
  readonly recipes: readonly StoredRecipe[];
  readonly activeId: string;
  readonly onSelect: (record: StoredRecipe) => void;
  readonly onDuplicate: (record: StoredRecipe) => void;
  readonly onDelete: (record: StoredRecipe) => void;
}

export function LibraryView({
  recipes,
  activeId,
  onSelect,
  onDuplicate,
  onDelete,
}: LibraryViewProps) {
  const [cameraFilter, setCameraFilter] = useState<'all' | CameraId>('all');

  const filtered = useMemo(
    () => (cameraFilter === 'all' ? recipes : recipes.filter((r) => r.recipe.camera === cameraFilter)),
    [recipes, cameraFilter],
  );

  return (
    <section aria-label="Recipe library">
      <div className="cf-page-head">
        <h1 className="cf-page-title">Library</h1>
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
    </section>
  );
}
