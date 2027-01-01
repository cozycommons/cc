export const FPS_CONTROLS_STORAGE_KEY = 'cozy_arcade_fps_controls_v1';

export const DEFAULT_FPS_CONTROLS = {
  apply: false,
  dpi: 800,
  sensitivity: 3.0,
  fov: 90,
  fps_cap: 144,
  raw_mouse: true,
  invert_y: false,
  ads_mode: 'unchanged',
};

export const FPS_CONTROL_PRESETS = [
  {
    id: 'balanced_crisp',
    label: 'Balanced Crisp (90 FOV · 3.0 sens)',
    values: { apply: true, sensitivity: 3.0, fov: 90, fps_cap: 144, raw_mouse: true, invert_y: false, ads_mode: 'hold' },
  },
  {
    id: 'low_sens_tac',
    label: 'Low-Sens Tac (95 FOV · 1.8 sens)',
    values: { apply: true, sensitivity: 1.8, fov: 95, fps_cap: 240, raw_mouse: true, invert_y: false, ads_mode: 'hold' },
  },
  {
    id: 'classic_cod4',
    label: 'Classic CoD4 (80 FOV · 4.5 sens)',
    values: { apply: true, sensitivity: 4.5, fov: 80, fps_cap: 125, raw_mouse: true, invert_y: false, ads_mode: 'hold' },
  },
  {
    id: 'ingame',
    label: 'Use In-Game Settings',
    values: { apply: false },
  },
];

export function computeCmPer360(dpi, sensitivity, mYaw = 0.022) {
  const d = Number(dpi);
  const s = Number(sensitivity);
  if (!Number.isFinite(d) || !Number.isFinite(s) || d <= 0 || s <= 0) return null;
  return Number(((2.54 * 360) / (d * s * mYaw)).toFixed(1));
}

export function loadSavedFpsControls() {
  try {
    const raw = window.localStorage.getItem(FPS_CONTROLS_STORAGE_KEY);
    if (!raw) return DEFAULT_FPS_CONTROLS;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return DEFAULT_FPS_CONTROLS;
    return { ...DEFAULT_FPS_CONTROLS, ...parsed };
  } catch {
    return DEFAULT_FPS_CONTROLS;
  }
}

export function saveFpsControls(next) {
  try {
    window.localStorage.setItem(FPS_CONTROLS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota / private mode failures
  }
}
