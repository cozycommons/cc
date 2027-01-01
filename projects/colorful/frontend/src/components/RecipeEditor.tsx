import React, { useMemo, useState } from 'react';
import { Button } from '@ui-sdk/react/button';
import { colorfulBridge } from '../bridge.ts';
import type { RecipeRevision, StoredRecipe } from '../bridgeTypes.ts';
import { sanitizeRecipeRevisions, validateRecipeRevision } from '../revisionValidation.ts';
import { AlertTriangle, ArrowRightLeft, Check, Copy, Link2, Save, X } from 'lucide-react';
import {
  CAMERAS,
  CAMERA_LIST,
  FILTER_EFFECT_OPTIONS,
  TONING_OPTIONS,
  TOGGLE_STRENGTH_OPTIONS,
  adaptRecipeToCamera,
  checkCameraCompatibility,
  fingerprintRecipe,
  type CameraId,
  type RecipeV1,
} from '../../../src/core/recipeV1.ts';
import { formatWbShiftText } from '../../../src/core/exporters.ts';
import {
  describeTaste,
  diffRecipes,
  findNearestRecipes,
} from '../../../src/core/taste.ts';
import { translateRecipe, type TranslationResult } from '../../../src/core/translate.ts';

interface RecipeEditorProps {
  readonly recipe: RecipeV1;
  readonly libraryRecipes?: readonly RecipeV1[];
  readonly signedIn: boolean;
  readonly canShare: boolean;
  readonly saved: StoredRecipe | null;
  readonly onRevoke: () => Promise<void>;
  readonly saving: boolean;
  readonly onChange: (next: RecipeV1) => void;
  readonly onSave: () => void;
  readonly onSaveTranslated: (translated: RecipeV1) => void;
  readonly onDuplicate: () => void;
  readonly onShare: () => Promise<void>;
  readonly onNotify: (message: string) => void;
  readonly listRevisions?: (id: string) => Promise<readonly RecipeRevision[]>;
}

interface SliderControlProps {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step?: number;
  readonly formatValue?: (v: number) => string;
  readonly onChange: (value: number) => void;
}

function SliderControl({
  id,
  label,
  value,
  min,
  max,
  step = 1,
  formatValue = (v) => (v > 0 ? `+${v}` : `${v}`),
  onChange,
}: SliderControlProps) {
  return (
    <div className="cf-slider-row">
      <label className="cf-slider-label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        className="cf-range"
      />
      <span className="cf-mono cf-slider-val">{formatValue(value)}</span>
    </div>
  );
}

const MONOCHROME_EFFECTS = new Set([
  'Monotone',
  'Soft Monotone',
  'Hard Monotone',
  'Hi-Contrast B&W',
  'ACROS',
  'Monochrome',
  'Sepia',
]);

export function RecipeEditor({
  recipe,
  libraryRecipes = [],
  signedIn,
  canShare,
  saved,
  onRevoke,
  saving,
  onChange,
  onSave,
  onSaveTranslated,
  onDuplicate,
  onShare,
  onNotify,
  listRevisions = colorfulBridge.listRevisions,
}: RecipeEditorProps) {
  const [compatTarget, setCompatTarget] = useState<CameraId>(recipe.camera);
  const [copiedFp, setCopiedFp] = useState(false);
  const [translateTarget, setTranslateTarget] = useState<CameraId | null>(null);
  const [revisionError, setRevisionError] = useState<string | null>(null);
  const [similarMode, setSimilarMode] = useState<'similar' | 'opposite'>('similar');
  const [compareRecipeId, setCompareRecipeId] = useState<string>('');

  const revokeMessage = `Revoke the share link for “${saved?.recipe.name ?? recipe.name}”? Anyone using it will lose access.`;
  const cameraDef = CAMERAS[recipe.camera];
  const fingerprint = useMemo(() => fingerprintRecipe(recipe), [recipe]);
  const tasteSummary = useMemo(() => describeTaste(recipe), [recipe]);
  const similarMatches = useMemo(
    () =>
      findNearestRecipes(recipe, libraryRecipes, {
        opposite: similarMode === 'opposite',
        limit: 3,
      }),
    [recipe, libraryRecipes, similarMode],
  );
  const comparableRecipes = useMemo(
    () => libraryRecipes.filter((item) => item.id !== recipe.id),
    [libraryRecipes, recipe.id],
  );
  const selectedCompareRecipe = useMemo(
    () => comparableRecipes.find((item) => item.id === compareRecipeId) ?? null,
    [comparableRecipes, compareRecipeId],
  );
  const recipeDiffs = useMemo(
    () => (selectedCompareRecipe ? diffRecipes(selectedCompareRecipe, recipe) : []),
    [selectedCompareRecipe, recipe],
  );
  const compatibility = useMemo(
    () => checkCameraCompatibility(recipe, compatTarget),
    [recipe, compatTarget],
  );
  const translationPreview: TranslationResult | null = useMemo(() => {
    if (!translateTarget || translateTarget === recipe.camera) return null;
    return translateRecipe(recipe, translateTarget);
  }, [recipe, translateTarget]);

  const isMono = MONOCHROME_EFFECTS.has(recipe.look.effect);
  const usesKelvin = recipe.wb.mode === 'Color Temp' || recipe.wb.mode === 'Kelvin';

  const updateLook = <K extends keyof RecipeV1['look']>(key: K, value: RecipeV1['look'][K]) => {
    onChange({
      ...recipe,
      look: {
        ...recipe.look,
        [key]: value,
      },
    });
  };

  const handleCameraSwitch = (targetCamera: CameraId) => {
    if (targetCamera === recipe.camera) return;
    const report = checkCameraCompatibility(recipe, targetCamera);
    const adapted = adaptRecipeToCamera(recipe, targetCamera);
    onChange(adapted);
    setCompatTarget(targetCamera);
    setTranslateTarget(null);
    if (report.issues.length > 0) {
      onNotify(`Switched to ${CAMERAS[targetCamera].label} (${report.issues.length} parameter adjustments).`);
    }
  };

  const handleCopyFingerprint = async () => {
    try {
      await navigator.clipboard.writeText(fingerprint);
      setCopiedFp(true);
      window.setTimeout(() => setCopiedFp(false), 1500);
    } catch {
      onNotify('Clipboard unavailable in this browser context.');
    }
  };

  const otherCameras = CAMERA_LIST.filter((cam) => cam.id !== recipe.camera);

  return (
    <aside className="cf-card cf-editor" aria-label="Recipe controls">
      <div className="cf-field">
        <label className="cf-label" htmlFor="cf-recipe-name">
          Recipe name
        </label>
        <input
          id="cf-recipe-name"
          type="text"
          className="cf-input"
          value={recipe.name}
          maxLength={80}
          onChange={(event) => onChange({ ...recipe, name: event.target.value })}
        />
      </div>

      <div className="cf-field">
        <span className="cf-label">Camera target</span>
        <div className="cf-camera-grid" role="group" aria-label="Camera target">
          {CAMERA_LIST.map((cam) => (
            <button
              key={cam.id}
              type="button"
              className="cf-camera-btn"
              aria-pressed={recipe.camera === cam.id}
              onClick={() => handleCameraSwitch(cam.id)}
            >
              {cam.shortLabel}
            </button>
          ))}
        </div>
      </div>

      <div className="cf-field">
        <span className="cf-label">
          <ArrowRightLeft size={12} aria-hidden="true" style={{ verticalAlign: 'text-bottom', marginRight: 4 }} />
          Translate to another body (45° WB projection)
        </span>
        <div className="cf-filter-row" role="group" aria-label="Translate recipe target">
          {otherCameras.map((cam) => (
            <button
              key={cam.id}
              type="button"
              className="cf-btn cf-btn-sm"
              aria-pressed={translateTarget === cam.id}
              onClick={() => setTranslateTarget((prev) => (prev === cam.id ? null : cam.id))}
            >
              Translate to {cam.shortLabel}
            </button>
          ))}
        </div>
      </div>

      {translationPreview && (
        <div className="cf-translate-box" role="region" aria-label="Translation preview">
          <div className="cf-card-head">
            <strong style={{ fontSize: 'var(--text-xs)' }}>
              {CAMERAS[recipe.camera].shortLabel} → {CAMERAS[translationPreview.targetCamera].label}
            </strong>
            <button
              type="button"
              className="cf-btn cf-btn-sm cf-btn-quiet"
              onClick={() => setTranslateTarget(null)}
              aria-label="Close translation preview"
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
          <div className="cf-mono" style={{ fontSize: 12 }}>
            {translationPreview.summary}
          </div>
          {translationPreview.fidelityNotes.length > 0 && (
            <ul className="cf-ble-notes">
              {translationPreview.fidelityNotes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
          <div className="cf-toolbar-group" style={{ marginTop: 6 }}>
            <button
              type="button"
              className="cf-btn cf-btn-sm"
              onClick={() => {
                onChange(translationPreview.recipe);
                setCompatTarget(translationPreview.targetCamera);
                setTranslateTarget(null);
                onNotify(`Applied translation to ${CAMERAS[translationPreview.targetCamera].label} in Studio.`);
              }}
            >
              Apply in Studio
            </button>
            <button
              type="button"
              className="cf-btn cf-btn-sm cf-btn-primary"
              disabled={!signedIn || saving}
              onClick={() => {
                onSaveTranslated(translationPreview.recipe);
                setCompatTarget(translationPreview.targetCamera);
                setTranslateTarget(null);
              }}
            >
              <Save size={13} aria-hidden="true" />
              {signedIn ? 'Save as new recipe' : 'Sign in to save'}
            </button>
          </div>
        </div>
      )}

      <div className="cf-fp-row">
        <div>
          <span className="cf-label">Fingerprint &amp; Taste</span>
          <div className="cf-mono" data-testid="recipe-fingerprint">
            {fingerprint}
          </div>
          <div style={{ marginTop: 4 }}>
            <span className="cf-badge cf-badge-info" data-testid="recipe-taste-badge">
              {tasteSummary}
            </span>
          </div>
        </div>
        <button
          type="button"
          className="cf-btn cf-btn-sm cf-btn-quiet"
          onClick={() => void handleCopyFingerprint()}
          aria-label="Copy recipe fingerprint"
        >
          {copiedFp ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          {copiedFp ? 'Copied' : 'Copy'}
        </button>
      </div>

      <div className="cf-field">
        <label className="cf-label" htmlFor="cf-compat-select">
          Check compatibility
        </label>
        <select
          id="cf-compat-select"
          className="cf-select"
          value={compatTarget}
          onChange={(event) => setCompatTarget(event.target.value as CameraId)}
        >
          {CAMERA_LIST.map((cam) => (
            <option key={cam.id} value={cam.id}>
              {cam.label} {cam.id === recipe.camera ? '(active)' : ''}
            </option>
          ))}
        </select>
      </div>

      {compatibility.issues.length > 0 && (
        <div
          className={`cf-compat-box ${compatibility.status === 'incompatible' ? 'is-error' : ''}`}
          role="status"
        >
          <div className="cf-toolbar-group">
            <AlertTriangle size={14} aria-hidden="true" />
            <strong>
              {compatibility.status === 'incompatible'
                ? `Incompatible with ${CAMERAS[compatTarget].shortLabel}`
                : `Adapted for ${CAMERAS[compatTarget].shortLabel}`}
            </strong>
          </div>
          <ul>
            {compatibility.issues.map((issue, idx) => (
              <li key={`${issue.field}-${idx}`}>
                {issue.message}
                {issue.suggestion ? ` ${issue.suggestion}` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div>
        <h2 className="cf-section-title">
          {cameraDef.brand === 'ricoh' ? 'Image Control' : 'Film Simulation'}
        </h2>
        <div className="cf-field">
          <label className="cf-label" htmlFor="cf-effect-select">
            Base profile
          </label>
          <select
            id="cf-effect-select"
            className="cf-select"
            value={recipe.look.effect}
            onChange={(event) => updateLook('effect', event.target.value)}
          >
            {cameraDef.effects.map((effect) => (
              <option key={effect} value={effect}>
                {effect}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div>
        <h2 className="cf-section-title">White Balance</h2>
        <div className="cf-slider-list">
          <div className="cf-field">
            <label className="cf-label" htmlFor="cf-wb-mode">
              Mode ({formatWbShiftText(recipe)})
            </label>
            <select
              id="cf-wb-mode"
              className="cf-select"
              value={recipe.wb.mode}
              onChange={(event) => {
                const mode = event.target.value;
                const needsK = mode === 'Color Temp' || mode === 'Kelvin';
                onChange({
                  ...recipe,
                  wb: {
                    ...recipe.wb,
                    mode,
                    kelvin: needsK ? (recipe.wb.kelvin ?? 5600) : null,
                  },
                });
              }}
            >
              {cameraDef.wbModes.map((mode) => (
                <option key={mode} value={mode}>
                  {mode}
                </option>
              ))}
            </select>
          </div>

          {usesKelvin && (
            <SliderControl
              id="cf-wb-kelvin"
              label="Kelvin"
              value={recipe.wb.kelvin ?? 5600}
              min={2500}
              max={10000}
              step={100}
              formatValue={(v) => `${v}K`}
              onChange={(kelvin) =>
                onChange({ ...recipe, wb: { ...recipe.wb, kelvin } })
              }
            />
          )}

          <SliderControl
            id="cf-wb-a"
            label={`Shift ${cameraDef.wbShiftLabels.aNegative}/${cameraDef.wbShiftLabels.aPositive}`}
            value={recipe.wb.shift.a}
            min={cameraDef.wbShiftRange.a.min}
            max={cameraDef.wbShiftRange.a.max}
            formatValue={(v) =>
              v === 0
                ? '0'
                : v > 0
                  ? `${cameraDef.wbShiftLabels.aPositive}${v}`
                  : `${cameraDef.wbShiftLabels.aNegative}${Math.abs(v)}`
            }
            onChange={(a) =>
              onChange({ ...recipe, wb: { ...recipe.wb, shift: { ...recipe.wb.shift, a } } })
            }
          />

          <SliderControl
            id="cf-wb-g"
            label={`Shift ${cameraDef.wbShiftLabels.gNegative}/${cameraDef.wbShiftLabels.gPositive}`}
            value={recipe.wb.shift.g}
            min={cameraDef.wbShiftRange.g.min}
            max={cameraDef.wbShiftRange.g.max}
            formatValue={(v) =>
              v === 0
                ? '0'
                : v > 0
                  ? `${cameraDef.wbShiftLabels.gPositive}${v}`
                  : `${cameraDef.wbShiftLabels.gNegative}${Math.abs(v)}`
            }
            onChange={(g) =>
              onChange({ ...recipe, wb: { ...recipe.wb, shift: { ...recipe.wb.shift, g } } })
            }
          />
        </div>
      </div>

      <div>
        <h2 className="cf-section-title">Tone &amp; Color</h2>
        <div className="cf-slider-list">
          {!isMono && (
            <SliderControl
              id="cf-saturation"
              label={cameraDef.brand === 'ricoh' ? 'Saturation' : 'Color'}
              value={recipe.look.saturation}
              min={cameraDef.lookRanges.saturation.min}
              max={cameraDef.lookRanges.saturation.max}
              onChange={(v) => updateLook('saturation', v)}
            />
          )}
          {cameraDef.lookRanges.hue && !isMono && (
            <SliderControl
              id="cf-hue"
              label="Hue"
              value={recipe.look.hue}
              min={cameraDef.lookRanges.hue.min}
              max={cameraDef.lookRanges.hue.max}
              onChange={(v) => updateLook('hue', v)}
            />
          )}
          {cameraDef.lookRanges.highLowKey && (
            <SliderControl
              id="cf-highlow"
              label="High / Low Key"
              value={recipe.look.highLowKey}
              min={cameraDef.lookRanges.highLowKey.min}
              max={cameraDef.lookRanges.highLowKey.max}
              onChange={(v) => updateLook('highLowKey', v)}
            />
          )}
          <SliderControl
            id="cf-contrast"
            label="Contrast"
            value={recipe.look.contrast}
            min={cameraDef.lookRanges.contrast.min}
            max={cameraDef.lookRanges.contrast.max}
            onChange={(v) => updateLook('contrast', v)}
          />
          <SliderControl
            id="cf-highlights"
            label="Highlights"
            value={recipe.look.contrastHighlight}
            min={cameraDef.lookRanges.contrastHighlight.min}
            max={cameraDef.lookRanges.contrastHighlight.max}
            onChange={(v) => updateLook('contrastHighlight', v)}
          />
          <SliderControl
            id="cf-shadows"
            label="Shadows"
            value={recipe.look.contrastShadow}
            min={cameraDef.lookRanges.contrastShadow.min}
            max={cameraDef.lookRanges.contrastShadow.max}
            onChange={(v) => updateLook('contrastShadow', v)}
          />
          <SliderControl
            id="cf-sharpness"
            label="Sharpness"
            value={recipe.look.sharpness}
            min={cameraDef.lookRanges.sharpness.min}
            max={cameraDef.lookRanges.sharpness.max}
            onChange={(v) => updateLook('sharpness', v)}
          />
          <SliderControl
            id="cf-clarity"
            label="Clarity"
            value={recipe.look.clarity}
            min={cameraDef.lookRanges.clarity.min}
            max={cameraDef.lookRanges.clarity.max}
            onChange={(v) => updateLook('clarity', v)}
          />
          {cameraDef.lookRanges.shading && (
            <SliderControl
              id="cf-shading"
              label="Shading"
              value={recipe.look.shading}
              min={cameraDef.lookRanges.shading.min}
              max={cameraDef.lookRanges.shading.max}
              onChange={(v) => updateLook('shading', v)}
            />
          )}
          <SliderControl
            id="cf-exposure"
            label="Exposure Bias"
            value={recipe.look.exposureBias}
            min={cameraDef.lookRanges.exposureBias.min}
            max={cameraDef.lookRanges.exposureBias.max}
            step={0.3}
            formatValue={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}`}
            onChange={(v) => updateLook('exposureBias', Number(v.toFixed(1)))}
          />

          {cameraDef.supportsGrain && (
            <div className="cf-field">
              <label className="cf-label" htmlFor="cf-grain">
                Grain effect
              </label>
              <select
                id="cf-grain"
                className="cf-select"
                value={recipe.look.grain}
                onChange={(event) => updateLook('grain', event.target.value as RecipeV1['look']['grain'])}
              >
                {cameraDef.grainOptions.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            </div>
          )}

          {cameraDef.supportsChromeEffect && (
            <div className="cf-field">
              <label className="cf-label" htmlFor="cf-chrome-effect">
                Color Chrome Effect
              </label>
              <select
                id="cf-chrome-effect"
                className="cf-select"
                value={recipe.look.chromeEffect}
                onChange={(event) =>
                  updateLook('chromeEffect', event.target.value as RecipeV1['look']['chromeEffect'])
                }
              >
                {TOGGLE_STRENGTH_OPTIONS.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            </div>
          )}

          {cameraDef.supportsChromeBlue && (
            <div className="cf-field">
              <label className="cf-label" htmlFor="cf-chrome-blue">
                Color Chrome FX Blue
              </label>
              <select
                id="cf-chrome-blue"
                className="cf-select"
                value={recipe.look.chromeBlue}
                onChange={(event) =>
                  updateLook('chromeBlue', event.target.value as RecipeV1['look']['chromeBlue'])
                }
              >
                {TOGGLE_STRENGTH_OPTIONS.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            </div>
          )}

          {isMono && (
            <>
              <div className="cf-field">
                <label className="cf-label" htmlFor="cf-filter-effect">
                  Filter effect
                </label>
                <select
                  id="cf-filter-effect"
                  className="cf-select"
                  value={recipe.look.filterEffect}
                  onChange={(event) =>
                    updateLook('filterEffect', event.target.value as RecipeV1['look']['filterEffect'])
                  }
                >
                  {FILTER_EFFECT_OPTIONS.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </div>
              <div className="cf-field">
                <label className="cf-label" htmlFor="cf-toning">
                  Toning
                </label>
                <select
                  id="cf-toning"
                  className="cf-select"
                  value={recipe.look.toning}
                  onChange={(event) =>
                    updateLook('toning', event.target.value as RecipeV1['look']['toning'])
                  }
                >
                  {TONING_OPTIONS.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </div>
            </>
          )}
        </div>
      </div>

      <div className="cf-editor-actions">
        <button
          type="button"
          className="cf-btn cf-btn-primary"
          disabled={!signedIn || saving}
          onClick={onSave}
        >
          <Save size={14} aria-hidden="true" />
          {saving ? 'Saving...' : signedIn ? 'Save recipe' : 'Sign in to save'}
        </button>
        <button type="button" className="cf-btn" onClick={onDuplicate}>
          Duplicate
        </button>
        {canShare && saved && (
          <Button className="cf-btn cf-btn-quiet" onClick={onShare} disabled={saving}>
            <Link2 size={14} aria-hidden="true" />
            {saved.shareToken ? 'Copy share link' : 'Share'}
          </Button>
        )}
        {saved?.shareToken && (
          <>
            <span className="cf-badge cf-badge-info">Share active</span>
            <Button className="cf-btn cf-btn-danger" disabled={saving} data-agent-confirm={revokeMessage}
              onClick={async () => {
                if (window.confirm(revokeMessage)) await onRevoke();
              }}>
              Revoke Share
            </Button>
          </>
        )}
      </div>
      {revisionError && (
        <p className="cf-compat-box is-error" role="alert">
          {revisionError}
        </p>
      )}
      {comparableRecipes.length > 0 && (
        <section className="cf-taste-compare" aria-label="Compare and find similar recipes">
          <div className="cf-card-head">
            <h2 className="cf-section-title" style={{ margin: 0 }}>
              Compare &amp; Find Similar
            </h2>
            <div className="cf-filter-row" role="group" aria-label="Similarity search mode">
              <button
                type="button"
                className="cf-camera-btn cf-tag-chip"
                aria-pressed={similarMode === 'similar'}
                onClick={() => setSimilarMode('similar')}
              >
                Most Similar
              </button>
              <button
                type="button"
                className="cf-camera-btn cf-tag-chip"
                aria-pressed={similarMode === 'opposite'}
                onClick={() => setSimilarMode('opposite')}
              >
                Most Opposite
              </button>
            </div>
          </div>

          <div className="cf-similar-list">
            {similarMatches.map((match) => (
              <div key={match.recipe.id} className="cf-similar-item">
                <div className="cf-similar-meta">
                  <strong>{match.recipe.name}</strong>
                  <span className="cf-muted-copy">
                    {CAMERAS[match.recipe.camera].shortLabel} · {match.description} ·{' '}
                    <span className="cf-mono">d={match.distance.toFixed(2)}</span>
                  </span>
                </div>
                <div className="cf-toolbar-group">
                  <button
                    type="button"
                    className="cf-btn cf-btn-sm cf-btn-quiet"
                    onClick={() => setCompareRecipeId(match.recipe.id)}
                  >
                    Diff
                  </button>
                  <button
                    type="button"
                    className="cf-btn cf-btn-sm"
                    onClick={() => {
                      onChange(match.recipe);
                      setCompatTarget(match.recipe.camera);
                      setTranslateTarget(null);
                      onNotify(`Loaded "${match.recipe.name}" in Studio.`);
                    }}
                  >
                    Load
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="cf-field" style={{ marginTop: 8 }}>
            <label className="cf-label" htmlFor="cf-diff-select">
              Diff active draft against
            </label>
            <select
              id="cf-diff-select"
              className="cf-select"
              value={compareRecipeId}
              onChange={(event) => setCompareRecipeId(event.target.value)}
            >
              <option value="">Select a recipe to compare…</option>
              {comparableRecipes.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} ({CAMERAS[item.camera].shortLabel})
                </option>
              ))}
            </select>
          </div>

          {selectedCompareRecipe && (
            <div className="cf-diff-wrap">
              {recipeDiffs.length === 0 ? (
                <p className="cf-muted-copy" style={{ margin: '6px 0 0 0' }}>
                  No parameter differences vs “{selectedCompareRecipe.name}”.
                </p>
              ) : (
                <table className="cf-menu-table cf-diff-table">
                  <thead>
                    <tr>
                      <th>Setting</th>
                      <th>Change</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recipeDiffs.map((diff) => (
                      <tr key={diff.field}>
                        <td>
                          <strong>{diff.label}</strong>
                          {diff.explanation && (
                            <div className="cf-muted-copy">{diff.explanation}</div>
                          )}
                        </td>
                        <td className="cf-mono">
                          {diff.beforeDisplay} → {diff.afterDisplay}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </section>
      )}
      {saved && (
        <RevisionHistory
          key={`${saved.id}-${saved.revisionCount}`}
          saved={saved}
          saving={saving}
          listRevisions={listRevisions}
          onLoad={revision => {
            const checked = validateRecipeRevision(revision, saved.id);
            if (!checked.ok) {
              const message = `Could not load revision: ${checked.reason}`;
              setRevisionError(message);
              onNotify(message);
              return;
            }
            setRevisionError(null);
            onChange(checked.revision.recipe);
            setCompatTarget(checked.revision.recipe.camera);
            setTranslateTarget(null);
            onNotify(`Loaded revision ${checked.revision.revisionNumber}. Save to make it the current version.`);
          }}
        />
      )}
    </aside>
  );
}

function RevisionHistory({ saved, saving, listRevisions, onLoad }: {
  saved: StoredRecipe;
  saving: boolean;
  listRevisions: (id: string) => Promise<readonly RecipeRevision[]>;
  onLoad: (revision: RecipeRevision) => void;
}) {
  const [revisions, setRevisions] = useState<readonly RecipeRevision[] | null>(null);
  const [error, setError] = useState('');
  const toggle = async () => {
    if (revisions) {
      setRevisions(null);
      return;
    }
    setError('');
    try {
      const raw = await listRevisions(saved.id);
      const { revisions: valid, skippedCount } = sanitizeRecipeRevisions(raw, saved.id);
      setRevisions(valid);
      if (skippedCount > 0) {
        setError(
          `Skipped ${skippedCount} invalid saved revision${skippedCount === 1 ? '' : 's'} that could not be validated.`,
        );
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load revisions.');
    }
  };
  return (
    <section aria-label="Saved revisions">
      <Button className="cf-btn cf-btn-sm" onClick={toggle} aria-expanded={Boolean(revisions)}>
        Revision History ({saved.revisionCount})
      </Button>
      {error && <p className="cf-compat-box is-error" role="alert">{error}</p>}
      {revisions && (
        <div className="cf-revisions">
          {!revisions.length && <p>No revisions available.</p>}
          {revisions.map(revision => {
            const message = `Replace your unsaved edits with revision ${revision.revisionNumber} of “${revision.recipe.name}”? You can review it before saving.`;
            return (
              <div key={revision.id} className="cf-card-head">
                <div>
                  <strong>Revision {revision.revisionNumber} · {revision.recipe.name}</strong>
                  <div className="cf-muted-copy">
                    {new Date(revision.createdAt).toLocaleString()} · {revision.recipe.look.effect}
                  </div>
                  {revision.note && <div>{revision.note}</div>}
                </div>
                <Button className="cf-btn cf-btn-sm" disabled={saving} data-agent-confirm={message}
                  onClick={() => {
                    if (window.confirm(message)) onLoad(revision);
                  }}>
                  Load revision {revision.revisionNumber}
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
