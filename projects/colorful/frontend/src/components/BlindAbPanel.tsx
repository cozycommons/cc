import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Download,
  Eye,
  EyeOff,
  FileImage,
  Play,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  BLIND_REASON_TAGS,
  LIGHTING_BUCKETS,
  classifyLightingBucket,
  createBlindRound,
  createBlindVote,
  fitBradleyTerry,
  getBlindTrialView,
  loadBlindVotes,
  recordBlindVote,
  renderIdentityKey,
  resolveTrialSides,
  saveBlindVotes,
  type BlindReasonTag,
  type BlindRound,
  type BlindVote,
  type BlindVoteOutcome,
  type LightingBucket,
} from '../../../src/core/blindAb.ts';
import { parseJpegExif } from '../../../src/core/exifReader.ts';
import {
  applyRecipeToImageBuffer,
  generateSyntheticReferenceChart,
  type SyntheticImageBuffer,
} from '../../../src/core/lut.ts';
import { CAMERAS, type RecipeV1 } from '../../../src/core/recipeV1.ts';
import type { StoredRecipe } from '../bridgeTypes.ts';

interface BlindAbPanelProps {
  readonly recipes: readonly StoredRecipe[];
  readonly onLoadRecipe: (recipe: RecipeV1) => void;
  readonly onNotify: (message: string) => void;
  readonly onVotingActiveChange?: (active: boolean) => void;
  readonly initialSeed?: string;
}

type BlindPhase = 'setup' | 'voting' | 'results';

const LIGHTING_BUCKET_LABELS: Readonly<Record<LightingBucket, string>> = {
  daylight_bright: 'Daylight (Bright)',
  shade_overcast: 'Shade / Overcast',
  indoor_warm: 'Indoor (Warm)',
  indoor_mixed: 'Indoor (Mixed)',
  night_flash: 'Night / Flash',
  unknown: 'Unspecified Light',
};

function downloadJsonFile(filename: string, payload: unknown): void {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function drawBufferToCanvas(canvas: HTMLCanvasElement | null, buffer: SyntheticImageBuffer | null): void {
  if (!canvas || !buffer) return;
  canvas.width = buffer.width;
  canvas.height = buffer.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const imageData = ctx.createImageData(buffer.width, buffer.height);
  imageData.data.set(buffer.data);
  ctx.putImageData(imageData, 0, 0);
}

function statusBadgeClass(status: 'separated' | 'leaning' | 'insufficient'): string {
  if (status === 'separated') return 'cf-badge-success';
  if (status === 'leaning') return 'cf-badge-warning';
  return 'cf-badge-info';
}

function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${Math.round(value * 100)}%`;
}

export function BlindAbPanel({
  recipes,
  onLoadRecipe,
  onNotify,
  onVotingActiveChange,
  initialSeed,
}: BlindAbPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const leftCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rightCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const trialStartRef = useRef<number>(Date.now());
  const mountedRef = useRef<boolean>(true);
  const loadSeqRef = useRef<number>(0);
  const pendingUrlRef = useRef<string | null>(null);
  const committedUrlRef = useRef<string | null>(null);
  const onVotingActiveChangeRef = useRef(onVotingActiveChange);
  onVotingActiveChangeRef.current = onVotingActiveChange;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  // Deduplicate library entries by full render identity (preserving visually distinct recipes)
  const uniqueEntries = useMemo(() => {
    const seen = new Set<string>();
    const out: StoredRecipe[] = [];
    for (const item of recipes) {
      const key = renderIdentityKey(item.recipe);
      if (!seen.has(key)) {
        seen.add(key);
        out.push(item);
      }
    }
    return out;
  }, [recipes]);

  const [selectedIds, setSelectedIds] = useState<readonly string[]>(() =>
    uniqueEntries.slice(0, Math.min(3, uniqueEntries.length)).map((item) => item.id),
  );
  const [lightingBucket, setLightingBucket] = useState<LightingBucket>('unknown');
  const [phase, setPhase] = useState<BlindPhase>('setup');
  const [round, setRound] = useState<BlindRound | null>(null);
  const [trialCursor, setTrialCursor] = useState<number>(0);
  const [roundIndex, setRoundIndex] = useState<number>(0);
  const [seedBase, setSeedBase] = useState<string>(() => initialSeed ?? `round-${Date.now()}`);
  const [selectedTags, setSelectedTags] = useState<readonly BlindReasonTag[]>([]);
  const [roundVotes, setRoundVotes] = useState<readonly BlindVote[]>([]);
  const [storedVotes, setStoredVotes] = useState<readonly BlindVote[]>(() => loadBlindVotes());
  const [isLoadingPhoto, setIsLoadingPhoto] = useState<boolean>(false);
  const [zoomState, setZoomState] = useState<{
    readonly active: boolean;
    readonly originX: number;
    readonly originY: number;
  }>({ active: false, originX: 50, originY: 50 });

  const syntheticChart = useMemo(() => generateSyntheticReferenceChart(600, 400), []);
  const [sourceBuffer, setSourceBuffer] = useState<SyntheticImageBuffer>(syntheticChart);
  const [sourceLabel, setSourceLabel] = useState<string>('Synthetic ColorChecker');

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
      onVotingActiveChangeRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    onVotingActiveChangeRef.current?.(phase === 'voting');
  }, [phase]);

  // Keep selectedIds valid if library list updates
  useEffect(() => {
    const validIds = new Set(uniqueEntries.map((item) => item.id));
    setSelectedIds((prev) => {
      const kept = prev.filter((id) => validIds.has(id));
      if (kept.length >= 2) return kept;
      return uniqueEntries.slice(0, Math.min(3, uniqueEntries.length)).map((item) => item.id);
    });
  }, [uniqueEntries]);

  const selectedRecipes = useMemo(
    () =>
      uniqueEntries
        .filter((item) => selectedIds.includes(item.id))
        .map((item) => item.recipe),
    [uniqueEntries, selectedIds],
  );

  const activeTrial = phase === 'voting' && round ? (round.trials[trialCursor] ?? null) : null;
  const activeTrialView = activeTrial ? getBlindTrialView(activeTrial) : null;

  // Render Left (Look A) and Right (Look B) buffers ONLY via resolveTrialSides
  const renderedSides = useMemo(() => {
    if (!activeTrial) return null;
    const { left, right } = resolveTrialSides(activeTrial);
    return {
      left: applyRecipeToImageBuffer(sourceBuffer, left),
      right: applyRecipeToImageBuffer(sourceBuffer, right),
    };
  }, [activeTrial, sourceBuffer]);

  useEffect(() => {
    if (phase !== 'voting' || !renderedSides) return;
    drawBufferToCanvas(leftCanvasRef.current, renderedSides.left);
    drawBufferToCanvas(rightCanvasRef.current, renderedSides.right);
  }, [phase, renderedSides]);

  const resultsSummary = useMemo(() => {
    if (phase !== 'results' || !round) return null;
    return fitBradleyTerry(roundVotes, round.participants);
  }, [phase, round, roundVotes]);

  const participantByKey = useMemo(() => {
    const map = new Map<string, RecipeV1>();
    if (!round) return map;
    for (const p of round.participants) {
      map.set(p.renderKey, p.recipe);
    }
    return map;
  }, [round]);

  const toggleRecipeSelection = (id: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(id)) {
        return prev.filter((item) => item !== id);
      }
      if (prev.length >= 4) {
        onNotify('Select between 2 and 4 recipes for a blind round.');
        return prev;
      }
      return [...prev, id];
    });
  };

  const handlePhotoSelect = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    event.target.value = '';

    const seq = ++loadSeqRef.current;
    if (pendingUrlRef.current) {
      URL.revokeObjectURL(pendingUrlRef.current);
      pendingUrlRef.current = null;
    }
    setIsLoadingPhoto(true);

    // Inspect EXIF in memory (zero uploads), committed ONLY if image decode succeeds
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
        const maxDim = 720;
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

      void exifPromise.then((exif) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setIsLoadingPhoto(false);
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
        if (exif?.hasExif) {
          const bucket = classifyLightingBucket({
            ev100: exif.ev100,
            iso: exif.iso,
            wbMode: exif.wbMode,
            flashFired: exif.flashFired,
          });
          if (bucket !== 'unknown') {
            setLightingBucket(bucket);
          }
        }
        onNotifyRef.current(`Loaded "${file.name}" locally for Blind A/B (never uploaded).`);
      });
    };

    img.onerror = () => {
      if (pendingUrlRef.current === objectUrl) {
        pendingUrlRef.current = null;
      }
      URL.revokeObjectURL(objectUrl);
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      setIsLoadingPhoto(false);
      onNotifyRef.current('Could not decode selected image file.');
    };

    img.src = objectUrl;
  };

  const startRound = (nextRoundIdx = 0, keepVotes = false) => {
    if (selectedRecipes.length < 2) {
      onNotify('Pick at least 2 distinct recipes to start a Blind A/B round.');
      return;
    }
    const nextSeed = keepVotes ? seedBase : (initialSeed ?? `round-${Date.now()}`);
    const created = createBlindRound(selectedRecipes, {
      seed: nextSeed,
      lightingBucket,
      roundIndex: nextRoundIdx,
      captureId: sourceLabel === 'Synthetic ColorChecker' ? 'synthetic-chart' : 'local-photo',
    });
    setSeedBase(nextSeed);
    setRoundIndex(nextRoundIdx);
    setRound(created);
    setTrialCursor(0);
    setSelectedTags([]);
    setZoomState({ active: false, originX: 50, originY: 50 });
    if (!keepVotes) {
      setRoundVotes([]);
    }
    trialStartRef.current = Date.now();
    onVotingActiveChangeRef.current?.(true);
    setPhase('voting');
  };

  const handleToggleTag = (tag: BlindReasonTag) => {
    setSelectedTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag],
    );
  };

  const handleCanvasClick = (event: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      setZoomState((prev) => ({ ...prev, active: !prev.active }));
      return;
    }
    const relX = Math.max(0, Math.min(100, Math.round(((event.clientX - rect.left) / rect.width) * 100)));
    const relY = Math.max(0, Math.min(100, Math.round(((event.clientY - rect.top) / rect.height) * 100)));
    setZoomState((prev) =>
      prev.active
        ? { active: false, originX: 50, originY: 50 }
        : { active: true, originX: relX, originY: relY },
    );
  };

  const handleVote = (outcome: BlindVoteOutcome) => {
    if (!activeTrial || !round) return;
    const durationMs = Math.max(0, Date.now() - trialStartRef.current);
    const vote = createBlindVote(activeTrial, outcome, {
      reasonTags: selectedTags,
      durationMs,
    });

    const nextRoundVotes = recordBlindVote(roundVotes, vote);
    setRoundVotes(nextRoundVotes);

    try {
      const nextStored = recordBlindVote(storedVotes, vote);
      setStoredVotes(nextStored);
      saveBlindVotes(nextStored);
    } catch {
      // Ignore duplicate collision in long-term history if seed was reused
    }

    setSelectedTags([]);
    setZoomState({ active: false, originX: 50, originY: 50 });

    if (trialCursor + 1 >= round.trials.length) {
      onVotingActiveChangeRef.current?.(false);
      setPhase('results');
    } else {
      setTrialCursor(trialCursor + 1);
      trialStartRef.current = Date.now();
    }
  };

  const handleExportVotes = () => {
    if (!round || !resultsSummary) return;
    downloadJsonFile('colorful-blind-ab-votes.json', {
      schema: 'colorful.blind_ab.v1',
      exportedAt: new Date().toISOString(),
      lightingBucket: round.lightingBucket,
      status: resultsSummary.status,
      rankings: resultsSummary.rankings,
      votes: roundVotes,
    });
    onNotify(`Exported ${roundVotes.length} Blind A/B votes as JSON.`);
  };

  if (phase === 'voting' && activeTrialView) {
    const zoomStyle: React.CSSProperties = zoomState.active
      ? {
          transform: 'scale(2.5)',
          transformOrigin: `${zoomState.originX}% ${zoomState.originY}%`,
        }
      : {
          transform: 'scale(1)',
          transformOrigin: '50% 50%',
        };

    return (
      <section className="cf-card cf-blind-shell" aria-label="Blind A/B Comparison">
        <div className="cf-blind-head">
          <div className="cf-toolbar-group">
            <span className="cf-badge cf-badge-info">
              <EyeOff size={12} aria-hidden="true" />
              Blind Trial {activeTrialView.index + 1} of {activeTrialView.total}
            </span>
            <span className="cf-badge">{LIGHTING_BUCKET_LABELS[activeTrialView.lightingBucket]}</span>
          </div>
          <div className="cf-toolbar-group">
            <button
              type="button"
              className="cf-btn cf-btn-sm cf-btn-quiet"
              onClick={() =>
                setZoomState((prev) => ({
                  active: !prev.active,
                  originX: prev.active ? 50 : prev.originX,
                  originY: prev.active ? 50 : prev.originY,
                }))
              }
            >
              {zoomState.active ? <ZoomOut size={14} aria-hidden="true" /> : <ZoomIn size={14} aria-hidden="true" />}
              {zoomState.active ? 'Reset zoom' : '2.5× Synced Zoom'}
            </button>
            <button
              type="button"
              className="cf-btn cf-btn-sm"
              onClick={() => {
                onVotingActiveChangeRef.current?.(false);
                setPhase('results');
              }}
            >
              <Eye size={14} aria-hidden="true" />
              Reveal early
            </button>
          </div>
        </div>

        <p className="cf-muted-copy" style={{ margin: 0 }}>
          Click or tap either preview to toggle synchronized 2.5× zoom at the exact same spot. Recipe identities stay hidden until reveal.
        </p>

        <div className="cf-blind-compare-grid">
          <div className="cf-blind-pane">
            <div className="cf-blind-pane-head">
              <strong>Look A</strong>
              <span className="cf-muted-copy">Left</span>
            </div>
            <div className="cf-blind-canvas-frame">
              <canvas
                ref={leftCanvasRef}
                role="img"
                className={`cf-blind-canvas ${zoomState.active ? 'is-zoomed' : ''}`}
                style={zoomStyle}
                aria-label="Look A"
                onClick={handleCanvasClick}
              />
            </div>
          </div>

          <div className="cf-blind-pane">
            <div className="cf-blind-pane-head">
              <strong>Look B</strong>
              <span className="cf-muted-copy">Right</span>
            </div>
            <div className="cf-blind-canvas-frame">
              <canvas
                ref={rightCanvasRef}
                role="img"
                className={`cf-blind-canvas ${zoomState.active ? 'is-zoomed' : ''}`}
                style={zoomStyle}
                aria-label="Look B"
                onClick={handleCanvasClick}
              />
            </div>
          </div>
        </div>

        <div className="cf-blind-controls">
          <div className="cf-blind-vote-row" role="group" aria-label="Cast blind vote">
            <button
              type="button"
              className="cf-btn cf-btn-primary"
              onClick={() => handleVote('left')}
            >
              Pick A
            </button>
            <button
              type="button"
              className="cf-btn"
              onClick={() => handleVote('tie')}
            >
              Tie
            </button>
            <button
              type="button"
              className="cf-btn cf-btn-primary"
              onClick={() => handleVote('right')}
            >
              Pick B
            </button>
            <button
              type="button"
              className="cf-btn cf-btn-quiet"
              onClick={() => handleVote('skip')}
            >
              Skip
            </button>
          </div>

          <div className="cf-blind-tags" role="group" aria-label="Optional reason tags">
            <span className="cf-label" style={{ marginRight: 4 }}>Why?</span>
            {BLIND_REASON_TAGS.map((tag) => {
              const active = selectedTags.includes(tag);
              return (
                <button
                  key={tag}
                  type="button"
                  className="cf-camera-btn cf-tag-chip"
                  aria-pressed={active}
                  onClick={() => handleToggleTag(tag)}
                >
                  {tag}
                </button>
              );
            })}
          </div>
        </div>
      </section>
    );
  }

  if (phase === 'results' && round && resultsSummary) {
    const winnerRecipe = resultsSummary.winnerId
      ? (participantByKey.get(resultsSummary.winnerId) ?? null)
      : null;

    return (
      <section className="cf-card cf-blind-shell" aria-label="Blind A/B Results">
        <div className="cf-blind-head">
          <div>
            <h1 className="cf-page-title" style={{ fontSize: 'var(--text-lg)' }}>
              Blind A/B Results
            </h1>
            <p className="cf-muted-copy" style={{ margin: '4px 0 0 0' }}>
              {resultsSummary.totalVotes} vote{resultsSummary.totalVotes === 1 ? '' : 's'} ({resultsSummary.decisiveVotes} decisive, {resultsSummary.tieVotes} ties, {resultsSummary.skipVotes} skipped) · {LIGHTING_BUCKET_LABELS[round.lightingBucket]}
            </p>
          </div>
          <span className={`cf-badge ${statusBadgeClass(resultsSummary.status)}`}>
            {resultsSummary.status}
          </span>
        </div>

        <div className="cf-table-scroll">
          <table className="cf-menu-table cf-blind-table">
            <thead>
              <tr>
                <th>#</th>
                <th>Recipe</th>
                <th>Win Rate</th>
                <th>Wilson 95% CI</th>
                <th>W-L-T</th>
                <th>Elo</th>
                <th>Status</th>
                <th>Reasons</th>
              </tr>
            </thead>
            <tbody>
              {resultsSummary.rankings.map((row) => {
                const recipe = participantByKey.get(row.fingerprint);
                const reasonText = Object.entries(row.reasonTagCounts)
                  .map(([tag, count]) => `${tag} (${count})`)
                  .join(', ');
                return (
                  <tr key={row.fingerprint}>
                    <td className="cf-mono">#{row.rank}</td>
                    <td>
                      <strong>{row.label ?? row.fingerprint}</strong>
                      {recipe && (
                        <div className="cf-muted-copy">
                          {CAMERAS[recipe.camera].shortLabel} · {recipe.look.effect}
                        </div>
                      )}
                    </td>
                    <td className="cf-mono">{formatPercent(row.winRate)}</td>
                    <td className="cf-mono">
                      {row.comparisons > 0
                        ? `${Math.round(row.wilsonLow * 100)}%–${Math.round(row.wilsonHigh * 100)}%`
                        : '—'}
                    </td>
                    <td className="cf-mono">
                      {row.wins}-{row.losses}-{row.ties}
                    </td>
                    <td className="cf-mono">{row.elo.toFixed(1)}</td>
                    <td>
                      <span
                        className={`cf-badge ${
                          row.confidenceLabel === 'clear lead'
                            ? 'cf-badge-success'
                            : row.confidenceLabel === 'leaning'
                              ? 'cf-badge-warning'
                              : row.confidenceLabel === 'insufficient'
                                ? 'cf-badge-info'
                                : ''
                        }`}
                      >
                        {row.confidenceLabel}
                      </span>
                    </td>
                    <td>{reasonText || '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="cf-editor-actions">
          {winnerRecipe && (
            <button
              type="button"
              className="cf-btn cf-btn-primary"
              onClick={() => onLoadRecipe(winnerRecipe)}
            >
              <Sparkles size={14} aria-hidden="true" />
              Load Winner into Editor
            </button>
          )}
          <button
            type="button"
            className="cf-btn"
            onClick={() => startRound(roundIndex + 1, true)}
          >
            <Play size={14} aria-hidden="true" />
            Add Another Round
          </button>
          <button
            type="button"
            className="cf-btn"
            onClick={handleExportVotes}
          >
            <Download size={14} aria-hidden="true" />
            Export Votes JSON
          </button>
          <button
            type="button"
            className="cf-btn cf-btn-quiet"
            onClick={() => setPhase('setup')}
          >
            <RotateCcw size={14} aria-hidden="true" />
            New Round
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="cf-card cf-blind-shell" aria-label="Blind A/B Setup">
      <div className="cf-blind-head">
        <div>
          <h1 className="cf-page-title" style={{ fontSize: 'var(--text-lg)' }}>
            Blind A/B Taste Test
          </h1>
          <p className="cf-muted-copy" style={{ margin: '4px 0 0 0' }}>
            Compare 2–4 recipes side-by-side with randomized Left/Right placement and hidden names, then rank with Bradley-Terry + Wilson 95% confidence intervals.
          </p>
        </div>
        <span className="cf-privacy-note">
          <ShieldCheck size={14} aria-hidden="true" />
          100% in browser — zero uploads
        </span>
      </div>

      <div className="cf-blind-setup-grid">
        <div className="cf-field">
          <span className="cf-label">1. Select 2–4 recipes ({selectedRecipes.length} selected)</span>
          <div className="cf-blind-recipe-list" role="group" aria-label="Select recipes for blind test">
            {uniqueEntries.map((item) => {
              const checked = selectedIds.includes(item.id);
              const cam = CAMERAS[item.recipe.camera];
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`cf-blind-recipe-option ${checked ? 'is-selected' : ''}`}
                  aria-pressed={checked}
                  onClick={() => toggleRecipeSelection(item.id)}
                >
                  <span className="cf-blind-check" aria-hidden="true">
                    {checked && <Check size={12} />}
                  </span>
                  <span className="cf-blind-recipe-meta">
                    <strong>{item.recipe.name}</strong>
                    <span className="cf-muted-copy">
                      {cam.shortLabel} · {item.recipe.look.effect}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="cf-field">
          <span className="cf-label">2. Test Scene &amp; Lighting Bucket</span>
          <div className="cf-toolbar-group">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              hidden
              aria-label="Choose local photo for Blind A/B comparison"
              onChange={handlePhotoSelect}
            />
            <button
              type="button"
              className="cf-btn cf-btn-sm"
              onClick={() => fileInputRef.current?.click()}
            >
              <FileImage size={14} aria-hidden="true" />
              Choose local photo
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
                  setIsLoadingPhoto(false);
                  setSourceBuffer(syntheticChart);
                  setSourceLabel('Synthetic ColorChecker');
                }}
              >
                <RotateCcw size={14} aria-hidden="true" />
                Use test scene
              </button>
            )}
          </div>
          <span className="cf-muted-copy">Active scene: {sourceLabel}</span>

          <label className="cf-label" htmlFor="cf-blind-bucket" style={{ marginTop: 8 }}>
            Lighting bucket
          </label>
          <select
            id="cf-blind-bucket"
            className="cf-select"
            value={lightingBucket}
            onChange={(event) => setLightingBucket(event.target.value as LightingBucket)}
          >
            {LIGHTING_BUCKETS.map((bucket) => (
              <option key={bucket} value={bucket}>
                {LIGHTING_BUCKET_LABELS[bucket]}
              </option>
            ))}
          </select>

          <p className="cf-muted-copy" style={{ margin: '8px 0 0 0' }}>
            {selectedRecipes.length >= 2
              ? `${(selectedRecipes.length * (selectedRecipes.length - 1)) / 2} randomized pairwise trial${selectedRecipes.length === 2 ? '' : 's'} per round.`
              : 'Select at least 2 distinct recipes to begin.'}
          </p>
        </div>
      </div>

      <div className="cf-editor-actions">
        <button
          type="button"
          className="cf-btn cf-btn-primary"
          disabled={selectedRecipes.length < 2 || isLoadingPhoto}
          onClick={() => startRound(0, false)}
        >
          <Play size={14} aria-hidden="true" />
          {isLoadingPhoto ? 'Loading photo…' : 'Start Blind Round'}
        </button>
        {storedVotes.length > 0 && (
          <span className="cf-muted-copy">
            {storedVotes.length} vote{storedVotes.length === 1 ? '' : 's'} saved locally
          </span>
        )}
      </div>
    </section>
  );
}
