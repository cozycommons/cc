import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Download, FileImage, MoveHorizontal, RotateCcw, ShieldCheck } from 'lucide-react';
import {
  applyRecipeToImageBuffer,
  generateCubeLut,
  generateSyntheticReferenceChart,
  type SyntheticImageBuffer,
} from '../../../src/core/lut.ts';
import { exportGrkitRecipesTxt, exportRecipeJson } from '../../../src/core/exporters.ts';
import type { RecipeV1 } from '../../../src/core/recipeV1.ts';

interface StudioPreviewProps {
  readonly recipe: RecipeV1;
  readonly onNotify: (message: string) => void;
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

export function StudioPreview({ recipe, onNotify }: StudioPreviewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const syntheticChart = useMemo(() => generateSyntheticReferenceChart(720, 480), []);
  const [sourceBuffer, setSourceBuffer] = useState<SyntheticImageBuffer>(syntheticChart);
  const [sourceLabel, setSourceLabel] = useState<string>('Synthetic ColorChecker');
  const [splitPercent, setSplitPercent] = useState<number>(50);
  const [dragging, setDragging] = useState<boolean>(false);

  const gradedBuffer = useMemo(
    () => applyRecipeToImageBuffer(sourceBuffer, recipe),
    [sourceBuffer, recipe],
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
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const maxDim = 960;
        const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
        const width = Math.max(1, Math.round(img.naturalWidth * scale));
        const height = Math.max(1, Math.round(img.naturalHeight * scale));
        const offscreen = document.createElement('canvas');
        offscreen.width = width;
        offscreen.height = height;
        const ctx = offscreen.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, width, height);
        const imageData = ctx.getImageData(0, 0, width, height);
        setSourceBuffer({ width, height, data: imageData.data });
        setSourceLabel(file.name);
        onNotify(`Loaded "${file.name}" locally in browser memory.`);
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      onNotify('Could not decode selected image file.');
    };
    img.src = objectUrl;
    event.target.value = '';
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
                setSourceBuffer(syntheticChart);
                setSourceLabel('Synthetic ColorChecker');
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
