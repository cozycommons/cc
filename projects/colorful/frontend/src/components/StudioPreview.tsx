import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileImage,
  MoveHorizontal,
  RotateCcw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import {
  applyRecipeToImageBuffer,
  generateCubeLut,
  generateSyntheticReferenceChart,
  type SyntheticImageBuffer,
} from '../../../src/core/lut.ts';
import { exportGrkitRecipesTxt, exportRecipeJson } from '../../../src/core/exporters.ts';
import {
  exifToRecipePatch,
  formatExifSummaryBar,
  parseJpegExif,
  type ParsedJpegExif,
} from '../../../src/core/exifReader.ts';
import { scoreRecipe } from '../../../src/core/score.ts';
import { validateRecipeV1, type RecipeV1 } from '../../../src/core/recipeV1.ts';

interface StudioPreviewProps {
  readonly recipe: RecipeV1;
  readonly onNotify: (message: string) => void;
  readonly onApplyExifRecipe?: (next: RecipeV1) => void;
}

function downloadTextFile(filename: string, content: string, mime = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function slugifyName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'recipe';
}

function scoreToneClass(score: number): string {
  if (score >= 75) return 'cf-badge-success';
  if (score >= 50) return 'cf-badge-warning';
  return 'cf-badge-danger';
}

export function StudioPreview({ recipe, onNotify, onApplyExifRecipe }: StudioPreviewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef<boolean>(true);
  const loadSeqRef = useRef<number>(0);
  const pendingUrlRef = useRef<string | null>(null);
  const committedUrlRef = useRef<string | null>(null);
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      if (pendingUrlRef.current) {
        URL.revokeObjectURL(pendingUrlRef.current);
        pendingUrlRef.current = null;
      }
      if (committedUrlRef.current) {
        URL.revokeObjectURL(committedUrlRef.current);
        committedUrlRef.current = null;
      }
    };
  }, []);

  const syntheticChart = useMemo(() => generateSyntheticReferenceChart(720, 480), []);
  const [sourceBuffer, setSourceBuffer] = useState<SyntheticImageBuffer>(syntheticChart);
  const [sourceLabel, setSourceLabel] = useState<string>('Synthetic ColorChecker');
  const [photoExif, setPhotoExif] = useState<ParsedJpegExif | null>(null);
  const [splitPercent, setSplitPercent] = useState<number>(50);
  const [dragging, setDragging] = useState<boolean>(false);
  const [showScoreDetails, setShowScoreDetails] = useState<boolean>(false);

  const gradedBuffer = useMemo(
    () => applyRecipeToImageBuffer(sourceBuffer, recipe),
    [sourceBuffer, recipe],
  );
  const score = useMemo(() => scoreRecipe(recipe), [recipe]);
  const exifPatch = useMemo(
    () => (photoExif?.hasExif ? exifToRecipePatch(photoExif, recipe) : null),
    [photoExif, recipe],
  );
  const exifSummaryText = useMemo(
    () => (photoExif?.hasExif ? formatExifSummaryBar(photoExif) : ''),
    [photoExif],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = sourceBuffer.width;
    canvas.height = sourceBuffer.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const { width, height } = sourceBuffer;
    const splitX = Math.round((splitPercent / 100) * width);
    const composed = ctx.createImageData(width, height);
    const dst = composed.data;
    const orig = sourceBuffer.data;
    const grad = gradedBuffer.data;

    for (let y = 0; y < height; y += 1) {
      const rowOffset = y * width * 4;
      for (let x = 0; x < width; x += 1) {
        const idx = rowOffset + x * 4;
        const src = x < splitX ? orig : grad;
        dst[idx] = src[idx];
        dst[idx + 1] = src[idx + 1];
        dst[idx + 2] = src[idx + 2];
        dst[idx + 3] = src[idx + 3];
      }
    }
    ctx.putImageData(composed, 0, 0);
  }, [sourceBuffer, gradedBuffer, splitPercent]);

  const updateSplitFromClientX = (clientX: number) => {
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSplitPercent(Math.max(0, Math.min(100, Math.round(pct))));
  };

  useEffect(() => {
    if (!dragging) return;
    const onMove = (event: PointerEvent) => updateSplitFromClientX(event.clientX);
    const onUp = () => setDragging(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [dragging]);

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    event.target.value = '';

    const seq = ++loadSeqRef.current;
    if (pendingUrlRef.current) {
      URL.revokeObjectURL(pendingUrlRef.current);
      pendingUrlRef.current = null;
    }

    // Parse EXIF in memory alongside image decode; commit BOTH atomically only on decode success
    const exifPromise = file
      .arrayBuffer()
      .then((buf) => parseJpegExif(new Uint8Array(buf)))
      .catch(() => null);

    const objectUrl = URL.createObjectURL(file);
    pendingUrlRef.current = objectUrl;
    const img = new Image();

    img.onload = () => {
      if (pendingUrlRef.current === objectUrl) {
        pendingUrlRef.current = null;
      }
      if (!mountedRef.current || loadSeqRef.current !== seq) {
        URL.revokeObjectURL(objectUrl);
        return;
      }

      let decodedBuffer: SyntheticImageBuffer | null = null;
      try {
        const maxDim = 960;
        const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
        const width = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
        const height = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
        const offscreen = document.createElement('canvas');
        offscreen.width = width;
        offscreen.height = height;
        const ctx = offscreen.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, width, height);
          const imageData = ctx.getImageData(0, 0, width, height);
          decodedBuffer = { width, height, data: imageData.data };
        }
      } finally {
        URL.revokeObjectURL(objectUrl);
      }

      void exifPromise.then((parsedExif) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        if (!decodedBuffer) {
          onNotifyRef.current('Could not decode selected image file.');
          return;
        }
        if (committedUrlRef.current) {
          URL.revokeObjectURL(committedUrlRef.current);
          committedUrlRef.current = null;
        }
        setSourceBuffer(decodedBuffer);
        setSourceLabel(file.name);
        setPhotoExif(parsedExif?.hasExif ? parsedExif : null);
        onNotifyRef.current(`Loaded "${file.name}" locally in browser memory.`);
      });
    };

    img.onerror = () => {
      if (pendingUrlRef.current === objectUrl) {
        pendingUrlRef.current = null;
      }
      URL.revokeObjectURL(objectUrl);
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      onNotifyRef.current('Could not decode selected image file.');
    };

    img.src = objectUrl;
  };

  const handleDownloadCube = () => {
    const cube = generateCubeLut(recipe, 33);
    downloadTextFile(`${slugifyName(recipe.name)}-33.cube`, cube);
    onNotify('Downloaded 33³ .cube 3D LUT.');
  };

  const handleDownloadGrkit = () => {
    const result = exportGrkitRecipesTxt([recipe]);
    downloadTextFile('RECIPES.TXT', result.content);
    onNotify('Downloaded GRKit v1.6.0 RECIPES.TXT.');
  };

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(exportRecipeJson(recipe));
      onNotify('Copied RecipeV1 JSON to clipboard.');
    } catch {
      onNotify('Clipboard unavailable in this browser context.');
    }
  };

  return (
    <section className="cf-card cf-preview-card" aria-label="Live recipe preview">
      <div className="cf-preview-toolbar">
        <div className="cf-toolbar-group">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            onChange={handleFileChange}
            hidden
            aria-label="Choose local photo for browser preview"
          />
          <button
            type="button"
            className="cf-btn cf-btn-sm"
            onClick={() => fileInputRef.current?.click()}
          >
            <FileImage size={14} aria-hidden="true" />
            Open local photo
          </button>
          {sourceLabel !== 'Synthetic ColorChecker' && (
            <button
              type="button"
              className="cf-btn cf-btn-sm cf-btn-quiet"
              onClick={() => {
                loadSeqRef.current += 1;
                if (pendingUrlRef.current) {
                  URL.revokeObjectURL(pendingUrlRef.current);
                  pendingUrlRef.current = null;
                }
                setSourceBuffer(syntheticChart);
                setSourceLabel('Synthetic ColorChecker');
                setPhotoExif(null);
              }}
            >
              <RotateCcw size={14} aria-hidden="true" />
              Reset chart
            </button>
          )}
        </div>
        <span className="cf-privacy-note">
          <ShieldCheck size={14} aria-hidden="true" />
          Stays in your browser — never uploaded
        </span>
      </div>

      <div
        ref={stageRef}
        className="cf-stage-wrap"
        onPointerDown={(event) => {
          setDragging(true);
          updateSplitFromClientX(event.clientX);
        }}
      >
        <canvas
          ref={canvasRef}
          className="cf-stage-canvas"
          aria-label={`Before and after color preview of ${sourceLabel}`}
        />
        <span className="cf-stage-tag cf-stage-tag-left">Original</span>
        <span className="cf-stage-tag cf-stage-tag-right">{recipe.name}</span>
        <div className="cf-split-line" style={{ left: `${splitPercent}%` }} />
        <div
          className="cf-split-handle"
          style={{ left: `${splitPercent}%` }}
          aria-hidden="true"
        >
          <MoveHorizontal size={16} />
        </div>
      </div>

      <div className="cf-split-bar">
        <label htmlFor="cf-split-slider">A/B split</label>
        <input
          id="cf-split-slider"
          type="range"
          min={0}
          max={100}
          value={splitPercent}
          onChange={(event) => setSplitPercent(Number(event.target.value))}
          className="cf-range"
        />
        <span className="cf-mono cf-slider-val">{splitPercent}%</span>
      </div>

      {photoExif?.hasExif && exifSummaryText && (
        <div className="cf-exif-bar" role="region" aria-label="Detected photo EXIF metadata">
          <div className="cf-toolbar-group">
            <span className="cf-mono cf-exif-summary" data-testid="photo-exif-summary">
              {exifSummaryText}
            </span>
            {photoExif.lightingRegime !== 'unknown' && (
              <span className="cf-badge">{photoExif.lightingRegime.replace('_', ' ')}</span>
            )}
          </div>
          {onApplyExifRecipe && exifPatch?.changed && (
            <button
              type="button"
              className="cf-btn cf-btn-sm cf-btn-primary"
              onClick={() => {
                const validated = validateRecipeV1(exifPatch.recipe);
                if (!validated.ok) {
                  onNotify(`Could not apply EXIF: ${validated.errors[0] ?? 'invalid recipe'}`);
                  return;
                }
                onApplyExifRecipe(validated.recipe);
                onNotify(exifPatch.summary);
              }}
            >
              Apply Photo EXIF to Draft
            </button>
          )}
        </div>
      )}

      <div className="cf-score-strip" aria-label="Color physics score summary">
        <div className="cf-score-pills">
          <span className={`cf-badge cf-num ${scoreToneClass(score.daylightSkin.score)}`} data-testid="score-daylight-skin">
            Daylight Skin {Math.round(score.daylightSkin.score)}
          </span>
          <span className={`cf-badge cf-num ${scoreToneClass(score.indoorSkin.score)}`} data-testid="score-indoor-skin">
            Indoor Skin {Math.round(score.indoorSkin.score)}
          </span>
          <span className={`cf-badge cf-num ${scoreToneClass(score.blueSky.score)}`} data-testid="score-blue-sky">
            Blue Sky {Math.round(score.blueSky.score)}
          </span>
          <span className="cf-badge cf-badge-info" data-testid="score-fuji-equiv">
            <Sparkles size={12} aria-hidden="true" />
            Fuji ≈ {score.fujiEquivalence.simulation} ({Math.round(score.fujiEquivalence.confidence * 100)}%)
          </span>
        </div>
        <button
          type="button"
          className="cf-btn cf-btn-sm cf-btn-quiet"
          aria-expanded={showScoreDetails}
          onClick={() => setShowScoreDetails((prev) => !prev)}
        >
          {showScoreDetails ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
          {showScoreDetails ? 'Hide breakdown' : 'Breakdown'}
        </button>
      </div>

      {score.warnings.length > 0 && (
        <div className="cf-compat-box is-error" role="status">
          <div className="cf-toolbar-group">
            <AlertTriangle size={14} aria-hidden="true" />
            <strong>Color Science Alert</strong>
          </div>
          <ul>
            {score.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </div>
      )}

      {showScoreDetails && (
        <div className="cf-score-details">
          <div className="cf-score-detail-grid">
            <div>
              <h3 className="cf-section-title">Daylight Skin ({score.daylightSkin.score}/100)</h3>
              <ul className="cf-ble-notes">
                {score.daylightSkin.reasons.slice(0, 4).map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </div>
            <div>
              <h3 className="cf-section-title">Warm Indoor Skin ({score.indoorSkin.score}/100)</h3>
              <ul className="cf-ble-notes">
                {score.indoorSkin.reasons.slice(0, 4).map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </div>
            <div>
              <h3 className="cf-section-title">Blue Sky ({score.blueSky.score}/100)</h3>
              <ul className="cf-ble-notes">
                {score.blueSky.reasons.slice(0, 4).map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </div>
            <div>
              <h3 className="cf-section-title">Fuji Film Sim Match</h3>
              <p className="cf-muted-copy" style={{ margin: '0 0 4px 0' }}>
                {score.fujiEquivalence.reason}
              </p>
              <div className="cf-mono" style={{ fontSize: 12 }}>
                {score.fujiEquivalence.fujiHint}
              </div>
            </div>
          </div>
        </div>
      )}

      <div className="cf-export-strip">
        <span className="cf-slider-val">{sourceLabel}</span>
        <div className="cf-toolbar-group">
          <button type="button" className="cf-btn cf-btn-sm" onClick={handleDownloadCube}>
            <Download size={14} aria-hidden="true" />
            Download .cube
          </button>
          <button type="button" className="cf-btn cf-btn-sm" onClick={handleDownloadGrkit}>
            <Download size={14} aria-hidden="true" />
            RECIPES.TXT
          </button>
          <button type="button" className="cf-btn cf-btn-sm cf-btn-quiet" onClick={() => void handleCopyJson()}>
            <Copy size={14} aria-hidden="true" />
            Copy JSON
          </button>
        </div>
      </div>
    </section>
  );
}
