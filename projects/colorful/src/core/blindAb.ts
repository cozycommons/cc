import { z } from 'zod';
import { fingerprintRecipe, type RecipeFingerprint, type RecipeV1 } from './recipeV1.ts';
import { sha256Hex } from './sha256.ts';

export const LIGHTING_BUCKETS = [
  'daylight_bright',
  'shade_overcast',
  'indoor_warm',
  'indoor_mixed',
  'night_flash',
  'unknown',
] as const;

export type LightingBucket = (typeof LIGHTING_BUCKETS)[number];

export const BLIND_VOTE_OUTCOMES = ['left', 'right', 'tie', 'skip'] as const;
export type BlindVoteOutcome = (typeof BLIND_VOTE_OUTCOMES)[number];

export const BLIND_REASON_TAGS = ['skin', 'sky', 'contrast', 'warmth', 'grit'] as const;
export type BlindReasonTag = (typeof BLIND_REASON_TAGS)[number];

export const BLIND_AB_STORAGE_KEY = 'colorful.blind_ab.v1';
export const DEFAULT_MIN_COMPARISONS = 5;

const ELO_SCALE = 400 / Math.log(10);
const ELO_BASE = 1500;
const BT_ANCHOR_PRIOR = 0.1;

const LIGHTING_BUCKET_SET: ReadonlySet<string> = new Set(LIGHTING_BUCKETS);
const REASON_TAG_SET: ReadonlySet<string> = new Set(BLIND_REASON_TAGS);

const WARM_WB_KEYWORDS = new Set([
  'tungsten',
  'incandescent',
  'warm',
  'indoor_warm',
  'candle',
  'sodium',
  'warm_white',
]);

const MIXED_WB_KEYWORDS = new Set([
  'fluorescent',
  'daylight_fluorescent',
  'warm_white_fluorescent',
  'cool_white_fluorescent',
  'white_fluorescent',
  'fluorescent_d',
  'fluorescent_n',
  'fluorescent_w',
  'fluorescent_l',
  'fluorescent_1',
  'fluorescent_2',
  'fluorescent_3',
  'mixed',
  'indoor_mixed',
  'multi_auto',
  'cte',
]);

const SHADE_WB_KEYWORDS = new Set(['shade', 'cloudy', 'overcast', 'shade_overcast']);
const DAYLIGHT_WB_KEYWORDS = new Set([
  'daylight',
  'sunlight',
  'sunny',
  'direct_sunlight',
  'fine',
  'daylight_bright',
]);
const FLASH_WB_KEYWORDS = new Set(['flash', 'night_flash']);
const KELVIN_RE = /(\d{4,5})\s*k\b/i;

export interface ClassifyLightingBucketInput {
  readonly ev100?: number | null;
  readonly iso?: number | null;
  readonly wbMode?: string | null;
  readonly flashFired?: boolean | null;
}

export function classifyLightingBucket(input: ClassifyLightingBucketInput): LightingBucket {
  const { ev100 = null, iso = null, wbMode = null, flashFired = null } = input;
  if (flashFired === true) return 'night_flash';

  let wbNorm: string | null = null;
  let kelvinHint: number | null = null;
  if (typeof wbMode === 'string') {
    const cleaned = wbMode.trim().toLowerCase().replace(/[-\s]+/g, '_');
    if (cleaned) {
      wbNorm = cleaned;
      const match = KELVIN_RE.exec(wbMode);
      if (match) {
        kelvinHint = Number.parseInt(match[1], 10);
      }
    }
  }

  if (wbNorm && FLASH_WB_KEYWORDS.has(wbNorm)) {
    return 'night_flash';
  }

  if (typeof ev100 === 'number' && Number.isFinite(ev100)) {
    if (ev100 < 4) return 'night_flash';
    if (ev100 >= 12) {
      if (wbNorm && SHADE_WB_KEYWORDS.has(wbNorm) && ev100 < 13) {
        return 'shade_overcast';
      }
      return 'daylight_bright';
    }
    if (ev100 >= 9) return 'shade_overcast';
    if ((wbNorm && WARM_WB_KEYWORDS.has(wbNorm)) || (kelvinHint !== null && kelvinHint <= 3600)) {
      return 'indoor_warm';
    }
    return 'indoor_mixed';
  }

  if (wbNorm) {
    if (WARM_WB_KEYWORDS.has(wbNorm) || (kelvinHint !== null && kelvinHint <= 3600)) {
      return 'indoor_warm';
    }
    if (MIXED_WB_KEYWORDS.has(wbNorm) || (kelvinHint !== null && kelvinHint > 3600 && kelvinHint < 4800)) {
      return 'indoor_mixed';
    }
    if (SHADE_WB_KEYWORDS.has(wbNorm)) return 'shade_overcast';
    if (DAYLIGHT_WB_KEYWORDS.has(wbNorm)) return 'daylight_bright';
  }

  if (typeof iso === 'number' && Number.isFinite(iso) && iso > 0) {
    if (iso >= 3200) return 'night_flash';
    if (iso >= 800) return 'indoor_mixed';
    if (iso >= 250) return 'shade_overcast';
    return 'daylight_bright';
  }

  return 'unknown';
}

export interface BlindParticipant {
  readonly renderKey: string;
  readonly fingerprint: RecipeFingerprint;
  readonly recipe: RecipeV1;
}

export interface BlindTrial {
  readonly trialId: string;
  readonly index: number;
  readonly total: number;
  readonly captureId: string;
  readonly lightingBucket: LightingBucket;
  readonly leftFingerprint: string;
  readonly rightFingerprint: string;
  readonly wasSwapped: boolean;
  readonly leftRecipe: RecipeV1;
  readonly rightRecipe: RecipeV1;
}

function normalizeNum(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value === 0) return 0;
  return Object.is(value, -0) ? 0 : value;
}

/**
 * Render-identity key used for Blind A/B deduplication and participant tracking.
 * Incorporates the portable `rv1:` fingerprint plus every rendering-relevant
 * parameter consumed by `lut.ts` (including `exposureBias`, exact `grain` level,
 * `shading`, `clarity`, `chromeEffect`, `chromeBlue`, `toning`, `filterEffect`,
 * `sharpness`, `dynamicRange`, and white balance) so visually distinct looks
 * never collapse into one participant.
 */
export function renderIdentityKey(recipe: RecipeV1): string {
  const payload = {
    fp: fingerprintRecipe(recipe),
    camera: recipe.camera,
    look: {
      effect: recipe.look.effect,
      saturation: normalizeNum(recipe.look.saturation),
      hue: normalizeNum(recipe.look.hue),
      highLowKey: normalizeNum(recipe.look.highLowKey),
      contrast: normalizeNum(recipe.look.contrast),
      contrastHighlight: normalizeNum(recipe.look.contrastHighlight),
      contrastShadow: normalizeNum(recipe.look.contrastShadow),
      sharpness: normalizeNum(recipe.look.sharpness),
      shading: normalizeNum(recipe.look.shading),
      clarity: normalizeNum(recipe.look.clarity),
      exposureBias: normalizeNum(recipe.look.exposureBias),
      grain: recipe.look.grain,
      toning: recipe.look.toning,
      filterEffect: recipe.look.filterEffect,
      chromeEffect: recipe.look.chromeEffect,
      chromeBlue: recipe.look.chromeBlue,
      dynamicRange: recipe.look.dynamicRange,
    },
    wb: {
      mode: recipe.wb.mode,
      kelvin: recipe.wb.kelvin === null ? null : normalizeNum(recipe.wb.kelvin),
      a: normalizeNum(recipe.wb.shift.a),
      g: normalizeNum(recipe.wb.shift.g),
    },
  };
  return `rk1:${sha256Hex(JSON.stringify(payload)).slice(0, 16)}`;
}

/**
 * Strict blind view exposed to voting UI components.
 * NEVER includes recipe names, IDs, slugs, fingerprints, or `wasSwapped`.
 */
export interface BlindTrialView {
  readonly trialId: string;
  readonly index: number;
  readonly total: number;
  readonly lightingBucket: LightingBucket;
}

export interface BlindRound {
  readonly seed: string;
  readonly roundIndex: number;
  readonly captureId: string;
  readonly lightingBucket: LightingBucket;
  readonly participants: readonly BlindParticipant[];
  readonly trials: readonly BlindTrial[];
}

export interface CreateBlindRoundOptions {
  readonly seed?: string | number;
  readonly lightingBucket?: LightingBucket;
  readonly roundIndex?: number;
  readonly captureId?: string;
}

function deterministicShuffle<T>(items: readonly T[], seed: string, captureId: string, roundIndex: number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const hash = sha256Hex(JSON.stringify(['blind_ab_order_v1', seed, captureId, roundIndex, i]));
    const rand32 = Number.parseInt(hash.slice(0, 8), 16) >>> 0;
    const j = rand32 % (i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

export function createBlindRound(
  recipes: readonly RecipeV1[],
  options: CreateBlindRoundOptions = {},
): BlindRound {
  const seed = String(options.seed ?? '0');
  const lightingBucket: LightingBucket = options.lightingBucket ?? 'unknown';
  const roundIndex = options.roundIndex ?? 0;
  const captureId = (options.captureId ?? 'local-scene').trim() || 'local-scene';

  if (!LIGHTING_BUCKET_SET.has(lightingBucket)) {
    throw new Error(`Invalid lightingBucket: ${String(lightingBucket)}`);
  }
  if (!Number.isInteger(roundIndex) || roundIndex < 0) {
    throw new Error('roundIndex must be a non-negative integer');
  }

  const byKey = new Map<string, RecipeV1>();
  for (const recipe of recipes) {
    const key = renderIdentityKey(recipe);
    if (!byKey.has(key)) {
      byKey.set(key, recipe);
    }
  }

  const sortedKeys = [...byKey.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (sortedKeys.length < 2 || sortedKeys.length > 6) {
    throw new Error(`Blind A/B round requires between 2 and 6 distinct recipes (received ${sortedKeys.length}).`);
  }

  const participants: BlindParticipant[] = sortedKeys.map((renderKey) => {
    const recipe = byKey.get(renderKey)!;
    return {
      renderKey,
      fingerprint: fingerprintRecipe(recipe),
      recipe,
    };
  });

  const rawTrials: Omit<BlindTrial, 'index' | 'total'>[] = [];
  for (let i = 0; i < sortedKeys.length; i += 1) {
    for (let j = i + 1; j < sortedKeys.length; j += 1) {
      const keyA = sortedKeys[i];
      const keyB = sortedKeys[j];

      // Separate SHA-256 hash domains for swap bit vs opaque trial ID
      const swapDigest = sha256Hex(
        JSON.stringify(['blind_ab_swap_v1', seed, captureId, keyA, keyB, roundIndex]),
      );
      const wasSwapped = (Number.parseInt(swapDigest.slice(0, 2), 16) & 1) === 1;

      const idDigest = sha256Hex(
        JSON.stringify(['blind_ab_id_v1', seed, captureId, keyA, keyB, roundIndex]),
      );
      const trialId = `abt_${idDigest.slice(0, 16)}`;

      const leftFingerprint = wasSwapped ? keyB : keyA;
      const rightFingerprint = wasSwapped ? keyA : keyB;

      rawTrials.push({
        trialId,
        captureId,
        lightingBucket,
        leftFingerprint,
        rightFingerprint,
        wasSwapped,
        leftRecipe: byKey.get(leftFingerprint)!,
        rightRecipe: byKey.get(rightFingerprint)!,
      });
    }
  }

  const shuffled = deterministicShuffle(rawTrials, seed, captureId, roundIndex);
  const total = shuffled.length;
  const trials: BlindTrial[] = shuffled.map((item, index) => ({
    ...item,
    index,
    total,
  }));

  return {
    seed,
    roundIndex,
    captureId,
    lightingBucket,
    participants,
    trials,
  };
}

/**
 * Return ONLY opaque display metadata for the voting UI.
 * Never exposes recipe names, IDs, slugs, fingerprints, or `wasSwapped`.
 */
export function getBlindTrialView(trial: BlindTrial): BlindTrialView {
  return Object.freeze({
    trialId: trial.trialId,
    index: trial.index,
    total: trial.total,
    lightingBucket: trial.lightingBucket,
  });
}

/**
 * Strictly for the pixel/canvas renderer to fetch the Left/Right RecipeV1 objects.
 * Never render fields of these objects into DOM text, attributes, or aria labels while voting.
 */
export function resolveTrialSides(trial: BlindTrial): {
  readonly left: RecipeV1;
  readonly right: RecipeV1;
} {
  return {
    left: trial.leftRecipe,
    right: trial.rightRecipe,
  };
}

const PARTICIPANT_KEY_RE = /^(?:rv1|rk1):[0-9a-f]{16}$/;

export const BlindVoteSchema = z
  .object({
    trialId: z.string().min(1).max(80),
    captureId: z.string().min(1).max(120),
    lightingBucket: z.enum(LIGHTING_BUCKETS),
    leftFingerprint: z.string().regex(PARTICIPANT_KEY_RE),
    rightFingerprint: z.string().regex(PARTICIPANT_KEY_RE),
    outcome: z.enum(BLIND_VOTE_OUTCOMES),
    winnerFingerprint: z.string().regex(PARTICIPANT_KEY_RE).nullable(),
    loserFingerprint: z.string().regex(PARTICIPANT_KEY_RE).nullable(),
    wasSwapped: z.boolean(),
    reasonTags: z.array(z.enum(BLIND_REASON_TAGS)).max(BLIND_REASON_TAGS.length),
    durationMs: z.number().int().min(0).nullable().optional().default(null),
    decidedAt: z.string().min(1).max(64),
  })
  .superRefine((vote, ctx) => {
    if (vote.leftFingerprint === vote.rightFingerprint) {
      ctx.addIssue({
        code: 'custom',
        message: 'leftFingerprint and rightFingerprint must differ',
        path: ['rightFingerprint'],
      });
    }
    if (vote.outcome === 'left') {
      if (vote.winnerFingerprint !== vote.leftFingerprint || vote.loserFingerprint !== vote.rightFingerprint) {
        ctx.addIssue({
          code: 'custom',
          message: 'left outcome winner/loser mismatch',
          path: ['winnerFingerprint'],
        });
      }
    } else if (vote.outcome === 'right') {
      if (vote.winnerFingerprint !== vote.rightFingerprint || vote.loserFingerprint !== vote.leftFingerprint) {
        ctx.addIssue({
          code: 'custom',
          message: 'right outcome winner/loser mismatch',
          path: ['winnerFingerprint'],
        });
      }
    } else if (vote.winnerFingerprint !== null || vote.loserFingerprint !== null) {
      ctx.addIssue({
        code: 'custom',
        message: `${vote.outcome} outcome must not set winner/loser`,
        path: ['winnerFingerprint'],
      });
    }
  });

export type BlindVote = z.infer<typeof BlindVoteSchema>;

const BlindAbStoragePayloadSchema = z.object({
  version: z.literal(1),
  votes: z.array(BlindVoteSchema),
});

function normalizeReasonTags(tags?: readonly BlindReasonTag[]): BlindReasonTag[] {
  if (!tags || tags.length === 0) return [];
  const unique = new Set<BlindReasonTag>();
  for (const tag of tags) {
    if (!REASON_TAG_SET.has(tag)) {
      throw new Error(`Unsupported reason tag: ${String(tag)}`);
    }
    unique.add(tag);
  }
  return [...unique].sort();
}

export function createBlindVote(
  trial: BlindTrial,
  outcome: BlindVoteOutcome,
  options?: {
    readonly reasonTags?: readonly BlindReasonTag[];
    readonly durationMs?: number | null;
    readonly decidedAt?: string;
  },
): BlindVote {
  const winnerFingerprint =
    outcome === 'left'
      ? trial.leftFingerprint
      : outcome === 'right'
        ? trial.rightFingerprint
        : null;
  const loserFingerprint =
    outcome === 'left'
      ? trial.rightFingerprint
      : outcome === 'right'
        ? trial.leftFingerprint
        : null;

  const reasonTags = normalizeReasonTags(options?.reasonTags);
  const durationMs =
    typeof options?.durationMs === 'number' && Number.isFinite(options.durationMs) && options.durationMs >= 0
      ? Math.round(options.durationMs)
      : null;

  return BlindVoteSchema.parse({
    trialId: trial.trialId,
    captureId: trial.captureId,
    lightingBucket: trial.lightingBucket,
    leftFingerprint: trial.leftFingerprint,
    rightFingerprint: trial.rightFingerprint,
    outcome,
    winnerFingerprint,
    loserFingerprint,
    wasSwapped: trial.wasSwapped,
    reasonTags,
    durationMs,
    decidedAt: options?.decidedAt ?? new Date().toISOString(),
  });
}

function sameDecision(a: BlindVote, b: BlindVote): boolean {
  if (
    a.trialId !== b.trialId ||
    a.captureId !== b.captureId ||
    a.lightingBucket !== b.lightingBucket ||
    a.leftFingerprint !== b.leftFingerprint ||
    a.rightFingerprint !== b.rightFingerprint ||
    a.outcome !== b.outcome ||
    a.winnerFingerprint !== b.winnerFingerprint ||
    a.loserFingerprint !== b.loserFingerprint ||
    a.wasSwapped !== b.wasSwapped ||
    a.reasonTags.length !== b.reasonTags.length
  ) {
    return false;
  }
  return a.reasonTags.every((tag, idx) => tag === b.reasonTags[idx]);
}

/**
 * Record a vote into a list with idempotent duplicate detection by `trialId`.
 * Exact retries return the existing list unchanged; conflicting duplicates throw.
 */
export function recordBlindVote(
  existingVotes: readonly BlindVote[],
  vote: BlindVote,
): readonly BlindVote[] {
  const validated = BlindVoteSchema.parse(vote);
  const prior = existingVotes.find((entry) => entry.trialId === validated.trialId);
  if (prior) {
    if (sameDecision(prior, validated)) {
      return existingVotes;
    }
    throw new Error(`Vote already recorded for trial ${validated.trialId}`);
  }
  return [...existingVotes, validated];
}

export function serializeBlindVotes(votes: readonly BlindVote[]): string {
  const valid = votes.map((v) => BlindVoteSchema.parse(v));
  return JSON.stringify({ version: 1 as const, votes: valid });
}

export function deserializeBlindVotes(raw: string | null | undefined): readonly BlindVote[] {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsedJson: unknown = JSON.parse(raw);
    const full = BlindAbStoragePayloadSchema.safeParse(parsedJson);
    if (full.success) {
      return full.data.votes;
    }
    // Recover valid individual votes if the array had one bad entry
    if (
      parsedJson &&
      typeof parsedJson === 'object' &&
      'votes' in parsedJson &&
      Array.isArray((parsedJson as { votes: unknown }).votes)
    ) {
      const recovered: BlindVote[] = [];
      for (const item of (parsedJson as { votes: unknown[] }).votes) {
        const check = BlindVoteSchema.safeParse(item);
        if (check.success) recovered.push(check.data);
      }
      return recovered;
    }
    return [];
  } catch {
    return [];
  }
}

function getDefaultStorage(): Storage | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function loadBlindVotes(storage: Storage | null = getDefaultStorage()): readonly BlindVote[] {
  if (!storage) return [];
  try {
    return deserializeBlindVotes(storage.getItem(BLIND_AB_STORAGE_KEY));
  } catch {
    return [];
  }
}

export function saveBlindVotes(
  votes: readonly BlindVote[],
  storage: Storage | null = getDefaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(BLIND_AB_STORAGE_KEY, serializeBlindVotes(votes));
    return true;
  } catch {
    return false;
  }
}

export function clearBlindVotes(storage: Storage | null = getDefaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.removeItem(BLIND_AB_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

export interface WilsonInterval {
  readonly low: number;
  readonly high: number;
}

/**
 * Wilson score 95% confidence interval (default z = 1.96).
 */
export function wilsonInterval(wins: number, n: number, z = 1.96): WilsonInterval {
  if (!Number.isFinite(n) || n <= 0) {
    return { low: 0, high: 1 };
  }
  const p = Math.max(0, Math.min(1, wins / n));
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const varianceTerm = Math.max(0, (p * (1 - p) + z2 / (4 * n)) / n);
  const half = (z * Math.sqrt(varianceTerm)) / denom;
  return {
    low: Math.max(0, center - half),
    high: Math.min(1, center + half),
  };
}

export type BradleyTerryStatus = 'separated' | 'leaning' | 'insufficient';
export type ConfidenceLabel = 'clear lead' | 'leaning' | 'low confidence' | 'insufficient';

export interface BradleyTerryRankingRow {
  readonly rank: number;
  readonly fingerprint: string;
  readonly label: string | null;
  readonly btScore: number;
  readonly btStrength: number;
  readonly elo: number;
  readonly comparisons: number;
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
  readonly skips: number;
  readonly winRate: number | null;
  readonly wilsonLow: number;
  readonly wilsonHigh: number;
  readonly lowConfidence: boolean;
  readonly confidenceLabel: ConfidenceLabel;
  readonly reasonTagCounts: Readonly<Record<string, number>>;
}

export interface BradleyTerryPairwiseRow {
  readonly fingerprintA: string;
  readonly fingerprintB: string;
  readonly labelA: string | null;
  readonly labelB: string | null;
  readonly winsA: number;
  readonly winsB: number;
  readonly ties: number;
  readonly comparisons: number;
  readonly winRateA: number | null;
  readonly lowConfidence: boolean;
}

export interface BradleyTerrySummary {
  readonly lightingBucket: LightingBucket | 'all';
  readonly status: BradleyTerryStatus;
  readonly connected: boolean;
  readonly winnerId: string | null;
  readonly hasClearLeader: boolean;
  readonly totalVotes: number;
  readonly decisiveVotes: number;
  readonly tieVotes: number;
  readonly skipVotes: number;
  readonly minComparisons: number;
  readonly rankings: readonly BradleyTerryRankingRow[];
  readonly pairwise: readonly BradleyTerryPairwiseRow[];
}

export type BradleyTerryParticipantInput =
  | RecipeV1
  | BlindParticipant
  | { readonly fingerprint: string; readonly label?: string | null; readonly name?: string | null };

export interface FitBradleyTerryOptions {
  readonly lightingBucket?: LightingBucket | null;
  readonly minComparisons?: number;
  readonly prior?: number;
  readonly maxIter?: number;
  readonly tol?: number;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function solveBradleyTerryMM(
  fingerprints: readonly string[],
  effectiveWins: ReadonlyMap<string, number>,
  pairTotals: ReadonlyMap<string, number>,
  prior: number,
  maxIter: number,
  tol: number,
): Map<string, number> {
  const result = new Map<string, number>();
  if (fingerprints.length === 0) return result;
  if (fingerprints.length === 1) {
    result.set(fingerprints[0], 0);
    return result;
  }

  const strengths = new Map<string, number>();
  const opponents = new Map<string, string[]>();
  for (const fp of fingerprints) {
    strengths.set(fp, 1);
    opponents.set(fp, []);
  }

  for (const [pairKey, total] of pairTotals.entries()) {
    if (total <= 0) continue;
    const [fpA, fpB] = pairKey.split('|');
    opponents.get(fpA)?.push(fpB);
    opponents.get(fpB)?.push(fpA);
  }

  for (let iter = 0; iter < maxIter; iter += 1) {
    const updated = new Map<string, number>();
    let maxDelta = 0;

    for (const fp of fingerprints) {
      const opps = opponents.get(fp) ?? [];
      let wins = prior;
      let denom = (2 * prior) / ((strengths.get(fp) ?? 1) + 1);

      for (const opp of opps) {
        wins += effectiveWins.get(`${fp}|${opp}`) ?? 0;
        const pairKey = fp < opp ? `${fp}|${opp}` : `${opp}|${fp}`;
        const nIj = pairTotals.get(pairKey) ?? 0;
        denom += nIj / ((strengths.get(fp) ?? 1) + (strengths.get(opp) ?? 1));
      }

      updated.set(fp, denom > 0 ? wins / denom : 1);
    }

    let sumLog = 0;
    for (const val of updated.values()) {
      sumLog += Math.log(val);
    }
    const scale = Math.exp(sumLog / updated.size);

    for (const fp of fingerprints) {
      const prev = strengths.get(fp) ?? 1;
      const normP = (updated.get(fp) ?? 1) / scale;
      maxDelta = Math.max(maxDelta, Math.abs(Math.log(normP) - Math.log(prev)));
      strengths.set(fp, normP);
    }

    if (maxDelta < tol) break;
  }

  for (const fp of fingerprints) {
    result.set(fp, Math.log(strengths.get(fp) ?? 1));
  }
  return result;
}

function resolveParticipantLabel(
  item: BradleyTerryParticipantInput,
): { readonly fingerprint: string; readonly label: string | null } {
  if ('schemaVersion' in item) {
    return { fingerprint: renderIdentityKey(item), label: item.name };
  }
  if ('recipe' in item) {
    return { fingerprint: item.renderKey, label: item.recipe.name };
  }
  return {
    fingerprint: item.fingerprint,
    label: item.label ?? item.name ?? null,
  };
}

function isComparisonGraphConnected(
  fingerprints: readonly string[],
  pairTotals: ReadonlyMap<string, number>,
): boolean {
  if (fingerprints.length <= 1) return true;
  const adjacency = new Map<string, string[]>();
  for (const fp of fingerprints) {
    adjacency.set(fp, []);
  }
  for (const [pairKey, total] of pairTotals.entries()) {
    if (total <= 0) continue;
    const [fpA, fpB] = pairKey.split('|');
    adjacency.get(fpA)?.push(fpB);
    adjacency.get(fpB)?.push(fpA);
  }
  const visited = new Set<string>([fingerprints[0]]);
  const queue: string[] = [fingerprints[0]];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const neighbor of adjacency.get(current) ?? []) {
      if (!visited.has(neighbor)) {
        visited.add(neighbor);
        queue.push(neighbor);
      }
    }
  }
  return visited.size === fingerprints.length;
}

export function fitBradleyTerry(
  votes: readonly BlindVote[],
  participants: readonly BradleyTerryParticipantInput[] = [],
  options: FitBradleyTerryOptions = {},
): BradleyTerrySummary {
  const lightingBucket = options.lightingBucket ?? null;
  const minComparisons = options.minComparisons ?? DEFAULT_MIN_COMPARISONS;
  const prior = options.prior ?? BT_ANCHOR_PRIOR;
  const maxIter = options.maxIter ?? 200;
  const tol = options.tol ?? 1e-9;

  if (lightingBucket !== null && !LIGHTING_BUCKET_SET.has(lightingBucket)) {
    throw new Error(`Invalid lightingBucket: ${String(lightingBucket)}`);
  }
  if (!Number.isInteger(minComparisons) || minComparisons < 1) {
    throw new Error('minComparisons must be a positive integer');
  }

  const labelByFp = new Map<string, string | null>();
  const observedFps = new Set<string>();
  for (const p of participants) {
    const { fingerprint, label } = resolveParticipantLabel(p);
    observedFps.add(fingerprint);
    if (label !== null || !labelByFp.has(fingerprint)) {
      labelByFp.set(fingerprint, label);
    }
  }

  const filtered = lightingBucket === null
    ? votes
    : votes.filter((v) => v.lightingBucket === lightingBucket);

  let skipVotes = 0;
  let tieVotes = 0;
  let decisiveVotes = 0;

  const winsCount = new Map<string, number>();
  const lossesCount = new Map<string, number>();
  const tiesCount = new Map<string, number>();
  const skipsCount = new Map<string, number>();
  const comparisonsCount = new Map<string, number>();
  const effectiveWinsTotal = new Map<string, number>();
  const reasonTagsByWinner = new Map<string, Map<string, number>>();

  const effectivePairWins = new Map<string, number>();
  const pairDecisiveWins = new Map<string, number>();
  const pairTies = new Map<string, number>();
  const pairTotals = new Map<string, number>();

  const inc = (map: Map<string, number>, key: string, delta = 1) => {
    map.set(key, (map.get(key) ?? 0) + delta);
  };

  for (const vote of filtered) {
    const fpL = vote.leftFingerprint;
    const fpR = vote.rightFingerprint;
    if (vote.outcome === 'skip') {
      skipVotes += 1;
      inc(skipsCount, fpL, 1);
      inc(skipsCount, fpR, 1);
      continue;
    }

    observedFps.add(fpL);
    observedFps.add(fpR);

    const pairKey = fpL < fpR ? `${fpL}|${fpR}` : `${fpR}|${fpL}`;
    inc(pairTotals, pairKey, 1);
    inc(comparisonsCount, fpL, 1);
    inc(comparisonsCount, fpR, 1);

    if (vote.outcome === 'tie') {
      tieVotes += 1;
      inc(tiesCount, fpL, 1);
      inc(tiesCount, fpR, 1);
      inc(effectiveWinsTotal, fpL, 0.5);
      inc(effectiveWinsTotal, fpR, 0.5);
      inc(effectivePairWins, `${fpL}|${fpR}`, 0.5);
      inc(effectivePairWins, `${fpR}|${fpL}`, 0.5);
      inc(pairTies, pairKey, 1);
    } else {
      decisiveVotes += 1;
      const winner = vote.winnerFingerprint;
      const loser = vote.loserFingerprint;
      if (winner && loser) {
        inc(winsCount, winner, 1);
        inc(lossesCount, loser, 1);
        inc(effectiveWinsTotal, winner, 1);
        inc(effectivePairWins, `${winner}|${loser}`, 1);
        inc(pairDecisiveWins, `${winner}|${loser}`, 1);

        let tagMap = reasonTagsByWinner.get(winner);
        if (!tagMap) {
          tagMap = new Map<string, number>();
          reasonTagsByWinner.set(winner, tagMap);
        }
        for (const tag of vote.reasonTags) {
          inc(tagMap, tag, 1);
        }
      }
    }
  }

  const fingerprints = [...observedFps].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const btScores = solveBradleyTerryMM(fingerprints, effectivePairWins, pairTotals, prior, maxIter, tol);

  interface DraftRow {
    fingerprint: string;
    label: string | null;
    btScore: number;
    btStrength: number;
    elo: number;
    comparisons: number;
    wins: number;
    losses: number;
    ties: number;
    skips: number;
    winRate: number | null;
    wilsonLow: number;
    wilsonHigh: number;
    lowConfidence: boolean;
    reasonTagCounts: Record<string, number>;
  }

  const draftRows: DraftRow[] = fingerprints.map((fp) => {
    const comparisons = comparisonsCount.get(fp) ?? 0;
    const wins = winsCount.get(fp) ?? 0;
    const losses = lossesCount.get(fp) ?? 0;
    const ties = tiesCount.get(fp) ?? 0;
    const skips = skipsCount.get(fp) ?? 0;
    const theta = btScores.get(fp) ?? 0;
    const elo = ELO_BASE + ELO_SCALE * theta;
    const effWins = effectiveWinsTotal.get(fp) ?? 0;
    const ci = wilsonInterval(effWins, comparisons);

    const tagCountsObj: Record<string, number> = {};
    const tagMap = reasonTagsByWinner.get(fp);
    if (tagMap) {
      for (const [k, v] of [...tagMap.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        tagCountsObj[k] = v;
      }
    }

    return {
      fingerprint: fp,
      label: labelByFp.get(fp) ?? null,
      btScore: roundTo(theta, 4),
      btStrength: roundTo(Math.exp(theta), 4),
      elo: roundTo(elo, 1),
      comparisons,
      wins,
      losses,
      ties,
      skips,
      winRate: comparisons > 0 ? roundTo(effWins / comparisons, 4) : null,
      wilsonLow: roundTo(ci.low, 4),
      wilsonHigh: roundTo(ci.high, 4),
      lowConfidence: comparisons < minComparisons,
      reasonTagCounts: tagCountsObj,
    };
  });

  draftRows.sort(
    (a, b) =>
      b.elo - a.elo ||
      b.wins - a.wins ||
      b.comparisons - a.comparisons ||
      (a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0),
  );

  const connected = isComparisonGraphConnected(fingerprints, pairTotals);

  let separated = false;
  if (connected && draftRows.length >= 2 && decisiveVotes >= minComparisons) {
    const top = draftRows[0];
    const runnerUp = draftRows[1];
    if (top.comparisons >= minComparisons && runnerUp.comparisons >= minComparisons) {
      const topEff = top.wins + 0.5 * top.ties;
      const runEff = runnerUp.wins + 0.5 * runnerUp.ties;
      const topCi = wilsonInterval(topEff, top.comparisons);
      const runCi = wilsonInterval(runEff, runnerUp.comparisons);
      if (topCi.low > runCi.high && (top.winRate ?? 0) - (runnerUp.winRate ?? 0) >= 0.2) {
        separated = true;
      }
    }
  }

  const status: BradleyTerryStatus =
    decisiveVotes === 0 ? 'insufficient' : separated ? 'separated' : 'leaning';

  const rankings: BradleyTerryRankingRow[] = draftRows.map((row, idx) => {
    const rank = idx + 1;
    const hasDecisiveOutcome = row.wins > 0 || row.losses > 0;
    const confidenceLabel: ConfidenceLabel = !hasDecisiveOutcome
      ? 'insufficient'
      : row.lowConfidence
        ? 'low confidence'
        : separated && rank === 1
          ? 'clear lead'
          : 'leaning';
    return {
      rank,
      ...row,
      confidenceLabel,
    };
  });

  const topRow = rankings[0] ?? null;
  const secondRow = rankings[1] ?? null;
  const topOutranksSecond =
    secondRow === null ||
    topRow === null ||
    topRow.elo > secondRow.elo ||
    topRow.btScore > secondRow.btScore;
  const winnerId =
    status !== 'insufficient' &&
    topRow !== null &&
    topRow.wins > 0 &&
    topOutranksSecond
      ? topRow.fingerprint
      : null;
  const hasClearLeader = status === 'separated' && winnerId !== null;

  const pairwise: BradleyTerryPairwiseRow[] = [...pairTotals.keys()]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((pairKey) => {
      const [fpA, fpB] = pairKey.split('|');
      const total = pairTotals.get(pairKey) ?? 0;
      const winsA = pairDecisiveWins.get(`${fpA}|${fpB}`) ?? 0;
      const winsB = pairDecisiveWins.get(`${fpB}|${fpA}`) ?? 0;
      const ties = pairTies.get(pairKey) ?? 0;
      const effA = winsA + 0.5 * ties;
      return {
        fingerprintA: fpA,
        fingerprintB: fpB,
        labelA: labelByFp.get(fpA) ?? null,
        labelB: labelByFp.get(fpB) ?? null,
        winsA,
        winsB,
        ties,
        comparisons: total,
        winRateA: total > 0 ? roundTo(effA / total, 4) : null,
        lowConfidence: total < minComparisons,
      };
    });

  return {
    lightingBucket: lightingBucket ?? 'all',
    status,
    connected,
    winnerId,
    hasClearLeader,
    totalVotes: filtered.length,
    decisiveVotes,
    tieVotes,
    skipVotes,
    minComparisons,
    rankings,
    pairwise,
  };
}
