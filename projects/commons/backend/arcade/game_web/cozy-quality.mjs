// Shared quality, physical-pixel sizing, DRS, and 1-pass WebGPU spatial upscaling for Cozy Arcade shooters.
// Supports both fill-rate-limited laptops/phones (downscale + SGSR v1 upscale) and 4K/high-DPI desktops (RTX 4090 + TV).

export const QUALITY_MODES = Object.freeze(['auto', 'performance', 'balanced', 'high']);

export const QUALITY_TIERS = Object.freeze({
  performance: Object.freeze({
    id: 'performance',
    label: 'Performance',
    scale: 0.75,
    maxDpr: 1,
    maxHeight: 720,
    shadows: 'low',
    sharpen: true,
    sharpness: 0.7,
  }),
  balanced: Object.freeze({
    id: 'balanced',
    label: 'Balanced',
    scale: 1,
    maxDpr: 1.5,
    maxHeight: 1080,
    shadows: 'medium',
    sharpen: true,
    sharpness: 0.45,
  }),
  high: Object.freeze({
    id: 'high',
    label: 'High (Native / 4K)',
    scale: 1,
    maxDpr: 3,
    maxHeight: 2160,
    shadows: 'high',
    sharpen: false,
    sharpness: 0.25,
  }),
});

const STORE = 'cozy-quality';
const MIN_WIDTH = 320;
const MIN_HEIGHT = 180;

export function readQuality(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return QUALITY_MODES.includes(normalized) ? normalized : null;
}

function browserStorage() {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

function sentByLobby() {
  try {
    const { search, hash } = globalThis.location;
    return new URLSearchParams(search).get('quality') ?? new URLSearchParams(hash.slice(1)).get('quality');
  } catch {
    return null;
  }
}

// Initial boot hint only — Safari masks all Apple Silicon GPUs as generic "Apple GPU", so pair with createDrsController().
export function detectGpuTier({ renderer = '', mobile = false, dpr = 1 } = {}) {
  if (mobile) return 'performance';
  const gpu = String(renderer || '').toLowerCase();
  if (!gpu) return dpr >= 2 ? 'performance' : 'balanced';
  if (/swiftshader|llvmpipe|microsoft basic|adreno|mali|powervr|intel.*(uhd|hd|iris|graphics)|radeon\(tm\) graphics|vega\s*[0-9]/.test(gpu)) {
    return 'performance';
  }
  if (/rtx\s*(30[89]0|40[789]0|50[789]0)|rx\s*(6[89]\d0|7[89]\d0|90[789]0)|apple\s+m\d+\s+(max|ultra)/.test(gpu)) {
    return 'high';
  }
  // Safari masks every Apple Silicon desktop/laptop as "Apple GPU" — start balanced and let DRS settle.
  if (gpu === 'apple gpu') return 'balanced';
  if (/apple\s+m\d+/.test(gpu) && dpr >= 2) return 'performance';
  if (/rtx|gtx|geforce|radeon|rx\s*\d|arc\s*[ab]\d|apple\s+m\d+/.test(gpu)) return 'balanced';
  return dpr >= 2 ? 'performance' : 'balanced';
}

const even = (n, min) => Math.max(min, Math.round(n / 2) * 2);

export function computeCanvasSize({ cssWidth, cssHeight, dpr = 1, tier = 'balanced', scaleOverride = null }) {
  const spec = typeof tier === 'string' ? (QUALITY_TIERS[tier] || QUALITY_TIERS.balanced) : tier;
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const cw = Math.max(1, Number(cssWidth) || 1280);
  const ch = Math.max(1, Number(cssHeight) || 720);
  const nativeW = Math.round(cw * safeDpr);
  const nativeH = Math.round(ch * safeDpr);
  const effectiveDpr = Math.min(safeDpr, spec.maxDpr);
  const scale = Number.isFinite(scaleOverride) && scaleOverride > 0 ? scaleOverride : spec.scale;
  let targetW = cw * effectiveDpr * scale;
  let targetH = ch * effectiveDpr * scale;
  if (targetH > spec.maxHeight) {
    const down = spec.maxHeight / targetH;
    targetW *= down;
    targetH = spec.maxHeight;
  }
  const width = even(targetW, MIN_WIDTH);
  const height = even(targetH, MIN_HEIGHT);
  const upscaled = width < nativeW || height < nativeH;
  return {
    tier: spec.id,
    width,
    height,
    nativeWidth: nativeW,
    nativeHeight: nativeH,
    renderScale: Number((height / Math.max(1, nativeH)).toFixed(3)),
    effectiveDpr: Number(effectiveDpr.toFixed(2)),
    shadows: spec.shadows,
    upscaled,
    sharpen: Boolean(spec.sharpen && upscaled),
    sharpness: spec.sharpness,
  };
}

// Observes exact physical device pixels via devicePixelContentBoxSize (125-300% scaled 4K TVs),
// falling back to contentRect * devicePixelRatio on Safari and older browsers.
export function observePhysicalSize(element, onResize, {
  win = globalThis.window,
  Observer = globalThis.ResizeObserver,
} = {}) {
  if (!element || typeof onResize !== 'function') return () => {};
  const emit = (width, height, dpr) => {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    onResize({ width: w, height: h, dpr });
  };
  const fallbackRead = () => {
    const dpr = Number(win?.devicePixelRatio) || 1;
    const rect = element.getBoundingClientRect?.() || { width: element.clientWidth || 1280, height: element.clientHeight || 720 };
    emit(rect.width * dpr, rect.height * dpr, dpr);
  };
  if (!Observer) {
    fallbackRead();
    return () => {};
  }
  const observer = new Observer((entries) => {
    const entry = entries[entries.length - 1];
    if (!entry) return;
    const dpr = Number(win?.devicePixelRatio) || 1;
    const box = entry.devicePixelContentBoxSize?.[0];
    if (box && box.inlineSize > 0 && box.blockSize > 0) {
      emit(box.inlineSize, box.blockSize, dpr);
    } else if (entry.contentRect) {
      emit(entry.contentRect.width * dpr, entry.contentRect.height * dpr, dpr);
    } else {
      fallbackRead();
    }
  });
  try {
    observer.observe(element, { box: 'device-pixel-content-box' });
  } catch {
    observer.observe(element);
  }
  return () => observer.disconnect();
}

// Discrete-step Dynamic Resolution Scaling (DRS) controller with hysteresis.
// Keeps the swapchain fixed at native physical pixels while stepping an offscreen 3D render target.
export function createDrsController({
  targetFps = 60,
  steps = [0.5, 0.6, 0.7, 0.8, 0.9, 1.0],
  initialScale = 1.0,
  downFrames = 15,
  upFrames = 90,
  downMargin = 1.15,
  upMargin = 0.75,
  alpha = 0.2,
} = {}) {
  const ordered = [...steps].filter((s) => Number.isFinite(s) && s > 0).sort((a, b) => a - b);
  if (!ordered.length) ordered.push(1.0);
  const budgetMs = 1000 / Math.max(1, targetFps);
  let index = ordered.reduce(
    (best, val, i) => (Math.abs(val - initialScale) < Math.abs(ordered[best] - initialScale) ? i : best),
    ordered.length - 1,
  );
  let emaMs = budgetMs;
  let slowStreak = 0;
  let fastStreak = 0;

  function sample(frameMs) {
    if (!Number.isFinite(frameMs) || frameMs <= 0 || frameMs > 1000) return { scale: ordered[index], changed: false, emaMs };
    emaMs = emaMs * (1 - alpha) + frameMs * alpha;
    let changed = false;
    if (emaMs > budgetMs * downMargin) {
      slowStreak += 1;
      fastStreak = 0;
      if (slowStreak >= downFrames && index > 0) {
        index -= 1;
        slowStreak = 0;
        changed = true;
      }
    } else if (emaMs < budgetMs * upMargin) {
      fastStreak += 1;
      slowStreak = 0;
      if (fastStreak >= upFrames && index < ordered.length - 1) {
        index += 1;
        fastStreak = 0;
        changed = true;
      }
    } else {
      slowStreak = 0;
      fastStreak = 0;
    }
    return { scale: ordered[index], changed, emaMs: Number(emaMs.toFixed(2)) };
  }

  function reset(nextScale = ordered[ordered.length - 1]) {
    index = ordered.reduce(
      (best, val, i) => (Math.abs(val - nextScale) < Math.abs(ordered[best] - nextScale) ? i : best),
      ordered.length - 1,
    );
    emaMs = budgetMs;
    slowStreak = 0;
    fastStreak = 0;
    return ordered[index];
  }

  return {
    get scale() { return ordered[index]; },
    get emaMs() { return Number(emaMs.toFixed(2)); },
    sample,
    reset,
  };
}

export function createQuality({
  game,
  sent = sentByLobby(),
  renderer = '',
  mobile = false,
  dpr = globalThis.devicePixelRatio || 1,
  storage = browserStorage(),
}) {
  const key = `${STORE}:${game}`;
  let saved = {};
  try {
    saved = JSON.parse(storage.getItem(key)) || {};
  } catch { /* nothing saved, or storage disabled */ }
  let mode = readQuality(saved.mode);
  let lobby = readQuality(saved.lobby);

  const save = () => {
    try {
      storage.setItem(key, JSON.stringify({ mode, lobby }));
    } catch { /* still applies for this session */ }
  };
  const set = (value) => {
    const next = readQuality(value);
    if (next) {
      mode = next;
      save();
    }
    return mode ?? 'auto';
  };

  const fresh = readQuality(sent);
  if (fresh !== null && fresh !== lobby) {
    lobby = fresh;
    set(fresh);
  }

  const get = () => mode ?? 'auto';
  const resolved = (info = {}) => {
    const current = get();
    const tierId = current === 'auto'
      ? detectGpuTier({
          renderer: info.renderer ?? renderer,
          mobile: info.mobile ?? mobile,
          dpr: info.dpr ?? dpr,
        })
      : current;
    return QUALITY_TIERS[tierId] || QUALITY_TIERS.balanced;
  };
  const sizeFor = (cssWidth, cssHeight, currentDpr = dpr, info = {}) => computeCanvasSize({
    cssWidth,
    cssHeight,
    dpr: currentDpr,
    tier: resolved({ ...info, dpr: currentDpr }),
    scaleOverride: info.scaleOverride ?? null,
  });

  return { get, set, resolved, sizeFor };
}

export const SGSR1_WGSL = /* wgsl */ `
// 1-pass Qualcomm Snapdragon Game Super Resolution (SGSR v1) WGSL fragment port (edge-directed 12-tap FastLanczos).
// Copyright (c) 2025, Qualcomm Innovation Center, Inc. All rights reserved.
// SPDX-License-Identifier: BSD-3-Clause
struct SgsrParams { edgeThreshold: f32, edgeSharpness: f32, useEdgeDirection: f32, _pad: f32 };
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var srcSamp: sampler;
@group(0) @binding(2) var<uniform> params: SgsrParams;

struct VsOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };

@vertex fn vs(@builtin(vertex_index) i: u32) -> VsOut {
  var pts = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  let p = pts[i];
  var out: VsOut;
  out.pos = vec4(p, 0.0, 1.0);
  out.uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  return out;
}

fn fastLanczos2(x: f32) -> f32 {
  var wA = x - 4.0;
  let wB = x * wA - wA;
  wA = wA * wA;
  return wB * wA;
}

fn edgeDirection(left: vec4<f32>, right: vec4<f32>) -> vec2<f32> {
  let rxLz = right.x - left.z;
  let rwLy = right.w - left.y;
  let delta = vec2(rxLz + rwLy, rxLz - rwLy);
  let lenInv = inverseSqrt(delta.x * delta.x + delta.y * delta.y + 3.075740e-05);
  return delta * lenInv;
}

fn weightY(dx: f32, dy: f32, c: f32, stdVal: f32, dir: vec2<f32>, useDir: bool) -> vec2<f32> {
  var x: f32;
  if (useDir) {
    let edgeDis = dx * dir.y + dy * dir.x;
    x = (dx * dx + dy * dy) + (edgeDis * edgeDis) * (clamp(c * c * stdVal, 0.0, 1.0) * 0.7 - 1.0);
  } else {
    x = (dx * dx + dy * dy) * 0.55 + clamp(abs(c) * stdVal, 0.0, 1.0);
  }
  let w = fastLanczos2(x);
  return vec2(w, w * c);
}

@fragment fn fs(in: VsOut) -> @location(0) vec4<f32> {
  let dims = max(vec2<f32>(textureDimensions(srcTex, 0)), vec2(1.0));
  let rcp = 1.0 / dims;
  var rgb = textureSampleLevel(srcTex, srcSamp, in.uv, 0.0).rgb;

  let imgCoord = in.uv * dims + vec2(-0.5, 0.5);
  let imgCoordPixel = floor(imgCoord);
  var coord = imgCoordPixel * rcp;
  let pl = imgCoord - imgCoordPixel;

  var left = textureGather(1, srcTex, srcSamp, coord);
  let edgeVote = abs(left.z - left.y) + abs(rgb.g - left.y) + abs(rgb.g - left.z);
  if (edgeVote > params.edgeThreshold) {
    coord.x = coord.x + rcp.x;
    var right = textureGather(1, srcTex, srcSamp, coord + vec2(rcp.x, 0.0));
    let up = textureGather(1, srcTex, srcSamp, coord + vec2(0.0, -rcp.y)).wz;
    let down = textureGather(1, srcTex, srcSamp, coord + vec2(0.0, rcp.y)).yx;
    var upDown = vec4(up.x, up.y, down.x, down.y);

    let mean = (left.y + left.z + right.x + right.w) * 0.25;
    left = left - vec4(mean);
    right = right - vec4(mean);
    upDown = upDown - vec4(mean);
    let centerY = rgb.g - mean;

    let sum = abs(left.x) + abs(left.y) + abs(left.z) + abs(left.w)
            + abs(right.x) + abs(right.y) + abs(right.z) + abs(right.w)
            + abs(upDown.x) + abs(upDown.y) + abs(upDown.z) + abs(upDown.w);
    let useDir = params.useEdgeDirection >= 0.5;
    let safeSum = max(sum, 1e-4);
    let stdVal = select(2.181818 / safeSum, (10.14185 / safeSum) * (10.14185 / safeSum), useDir);
    let dir = select(vec2(0.0), edgeDirection(left, right), useDir);

    var aWY = weightY(pl.x,       pl.y + 1.0, upDown.x, stdVal, dir, useDir);
    aWY += weightY(pl.x - 1.0, pl.y + 1.0, upDown.y, stdVal, dir, useDir);
    aWY += weightY(pl.x - 1.0, pl.y - 2.0, upDown.z, stdVal, dir, useDir);
    aWY += weightY(pl.x,       pl.y - 2.0, upDown.w, stdVal, dir, useDir);
    aWY += weightY(pl.x + 1.0, pl.y - 1.0, left.x,   stdVal, dir, useDir);
    aWY += weightY(pl.x,       pl.y - 1.0, left.y,   stdVal, dir, useDir);
    aWY += weightY(pl.x,       pl.y,       left.z,   stdVal, dir, useDir);
    aWY += weightY(pl.x + 1.0, pl.y,       left.w,   stdVal, dir, useDir);
    aWY += weightY(pl.x - 1.0, pl.y - 1.0, right.x,  stdVal, dir, useDir);
    aWY += weightY(pl.x - 2.0, pl.y - 1.0, right.y,  stdVal, dir, useDir);
    aWY += weightY(pl.x - 2.0, pl.y,       right.z,  stdVal, dir, useDir);
    aWY += weightY(pl.x - 1.0, pl.y,       right.w,  stdVal, dir, useDir);

    let finalY = select(centerY, aWY.y / aWY.x, abs(aWY.x) > 1e-5);
    let maxY = max(max(left.y, left.z), max(right.x, right.w));
    let minY = min(min(left.y, left.z), min(right.x, right.w));
    let clampedY = clamp(params.edgeSharpness * finalY, minY, maxY);
    let deltaY = clamp(clampedY - centerY, -23.0 / 255.0, 23.0 / 255.0);
    rgb = clamp(rgb + vec3(deltaY), vec3(0.0), vec3(1.0));
  }
  return vec4(rgb, 1.0);
}
`;

// 5-tap contrast-adaptive spatial sharpening WGSL fallback (uses [0, 1] range attenuation 1.0 - mx).
export const CAS_WGSL = /* wgsl */ `
struct CasParams { sharpness: f32, _p0: f32, _p1: f32, _p2: f32 };
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var srcSamp: sampler;
@group(0) @binding(2) var<uniform> params: CasParams;

struct VsOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };

@vertex fn vs(@builtin(vertex_index) i: u32) -> VsOut {
  var pts = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  let p = pts[i];
  var out: VsOut;
  out.pos = vec4(p, 0.0, 1.0);
  out.uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  return out;
}

@fragment fn fs(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<f32>(textureDimensions(srcTex, 0));
  let step = 1.0 / max(dims, vec2(1.0));
  let c = textureSample(srcTex, srcSamp, in.uv).rgb;
  let sharp = clamp(params.sharpness, 0.0, 1.0);
  if (sharp <= 0.001) { return vec4(c, 1.0); }
  let n = textureSample(srcTex, srcSamp, in.uv + vec2(0.0, -step.y)).rgb;
  let s = textureSample(srcTex, srcSamp, in.uv + vec2(0.0,  step.y)).rgb;
  let w = textureSample(srcTex, srcSamp, in.uv + vec2(-step.x, 0.0)).rgb;
  let e = textureSample(srcTex, srcSamp, in.uv + vec2( step.x, 0.0)).rgb;
  let mn = min(min(min(n, s), min(w, e)), c);
  let mx = max(max(max(n, s), max(w, e)), c);
  let amp = clamp(min(mn, vec3(1.0) - mx) / max(mx, vec3(1e-4)), vec3(0.0), vec3(1.0));
  let wt = sqrt(amp) * mix(-0.125, -0.2, sharp);
  let outRgb = clamp((c + (n + s + w + e) * wt) / (1.0 + 4.0 * wt), vec3(0.0), vec3(1.0));
  return vec4(outRgb, 1.0);
}
`;

export function createUpscaleBlit(device, format, {
  mode = 'sgsr1',
  sharpness = 0.6,
  edgeThreshold = 8 / 255,
  edgeSharpness = 2.0,
  useEdgeDirection = true,
} = {}) {
  const isSgsr = mode !== 'cas';
  const module = device.createShaderModule({ code: isSgsr ? SGSR1_WGSL : CAS_WGSL });
  const pipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module, entryPoint: 'vs' },
    fragment: { module, entryPoint: 'fs', targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  });
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
  const uniform = device.createBuffer({
    size: 16,
    usage: globalThis.GPUBufferUsage ? GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST : 0x48,
  });
  const scratch = new Float32Array(4);
  const bindGroupLayout = pipeline.getBindGroupLayout(0);
  const bindGroups = new WeakMap();
  let lastParamKey = '';

  const writeUniform = (opts = {}) => {
    if (isSgsr) {
      const th = Number.isFinite(opts.edgeThreshold) ? opts.edgeThreshold : edgeThreshold;
      const sh = Number.isFinite(opts.edgeSharpness) ? opts.edgeSharpness : edgeSharpness;
      const dir = (opts.useEdgeDirection ?? useEdgeDirection) ? 1 : 0;
      const key = `${th}:${sh}:${dir}`;
      if (key !== lastParamKey) {
        lastParamKey = key;
        scratch[0] = th;
        scratch[1] = sh;
        scratch[2] = dir;
        scratch[3] = 0;
        device.queue.writeBuffer(uniform, 0, scratch);
      }
    } else {
      const raw = typeof opts === 'number' ? opts : opts.sharpness;
      const clamped = Math.min(1, Math.max(0, Number.isFinite(raw) ? raw : sharpness));
      const key = String(clamped);
      if (key !== lastParamKey) {
        lastParamKey = key;
        scratch[0] = clamped;
        scratch[1] = 0;
        scratch[2] = 0;
        scratch[3] = 0;
        device.queue.writeBuffer(uniform, 0, scratch);
      }
    }
  };
  writeUniform();

  return {
    mode: isSgsr ? 'sgsr1' : 'cas',
    render(encoder, sourceView, targetView, override) {
      if (override !== undefined) writeUniform(override);
      let group = bindGroups.get(sourceView);
      if (!group) {
        group = device.createBindGroup({
          layout: bindGroupLayout,
          entries: [
            { binding: 0, resource: sourceView },
            { binding: 1, resource: sampler },
            { binding: 2, resource: { buffer: uniform } },
          ],
        });
        bindGroups.set(sourceView, group);
      }
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: targetView, loadOp: 'clear', storeOp: 'store' }],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
    },
    destroy() {
      uniform.destroy?.();
    },
  };
}

export function createCasBlit(device, format, { sharpness = 0.6 } = {}) {
  return createUpscaleBlit(device, format, { mode: 'cas', sharpness });
}
