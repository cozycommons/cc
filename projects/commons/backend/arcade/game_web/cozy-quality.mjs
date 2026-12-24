// Shared quality, scaling, and optional WebGPU CAS sharpening for Cozy Arcade shooters.
// Supports both fill-rate-limited laptops/phones (downscale + sharpen) and 4K/high-DPI desktops (RTX 4090 + TV).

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
  if (/apple\s+m\d+/.test(gpu) && dpr >= 2) return 'performance';
  if (/rtx|gtx|geforce|radeon|rx\s*\d|arc\s*[ab]\d|apple\s+m\d+/.test(gpu)) return 'balanced';
  return dpr >= 2 ? 'performance' : 'balanced';
}

const even = (n, min) => Math.max(min, Math.round(n / 2) * 2);

export function computeCanvasSize({ cssWidth, cssHeight, dpr = 1, tier = 'balanced' }) {
  const spec = typeof tier === 'string' ? (QUALITY_TIERS[tier] || QUALITY_TIERS.balanced) : tier;
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const cw = Math.max(1, Number(cssWidth) || 1280);
  const ch = Math.max(1, Number(cssHeight) || 720);
  const nativeW = Math.round(cw * safeDpr);
  const nativeH = Math.round(ch * safeDpr);
  const effectiveDpr = Math.min(safeDpr, spec.maxDpr);
  let targetW = cw * effectiveDpr * spec.scale;
  let targetH = ch * effectiveDpr * spec.scale;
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
  });

  return { get, set, resolved, sizeFor };
}

// 5-tap AMD FidelityFX Contrast-Adaptive Sharpening (CAS) WGSL pass (spatial sharpening only, no frame interpolation).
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
  let amp = clamp(min(mn, 2.0 - mx) / max(mx, vec3(1e-4)), vec3(0.0), vec3(1.0));
  let wt = sqrt(amp) * mix(-0.125, -0.2, sharp);
  let outRgb = clamp((c + (n + s + w + e) * wt) / (1.0 + 4.0 * wt), vec3(0.0), vec3(1.0));
  return vec4(outRgb, 1.0);
}
`;

export function createCasBlit(device, format, { sharpness = 0.6 } = {}) {
  const module = device.createShaderModule({ code: CAS_WGSL });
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
  let lastSharpness = -1;
  const bindGroupLayout = pipeline.getBindGroupLayout(0);
  const bindGroups = new WeakMap();

  const updateSharpness = (value) => {
    const clamped = Math.min(1, Math.max(0, Number.isFinite(value) ? value : sharpness));
    if (clamped !== lastSharpness) {
      lastSharpness = clamped;
      scratch[0] = clamped;
      device.queue.writeBuffer(uniform, 0, scratch);
    }
  };
  updateSharpness(sharpness);

  return {
    render(encoder, sourceView, targetView, nextSharpness = lastSharpness) {
      updateSharpness(nextSharpness);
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
