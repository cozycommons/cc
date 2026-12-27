import { encodePhotoCode } from './photoCode.mjs';
import { newTraceId } from './trace.mjs';

const LABELS = {
  connect: 'Connecting…', auth: 'Signing in…', manifest: 'Reading the list…', download: 'Downloading…', warm: 'Starting…',
};
const ORDER = Object.keys(LABELS);
export const STAGE_LIMITS_MS = { connect: 5000, auth: 6000, manifest: 8000, download: 10000, warm: 20000 };

export function createLoadTracker({ trace = newTraceId(), parentTrace = null, limits, onChange } = {}) {
  const calm = { status: 'loading', errorClass: null, code: null, at: null };
  let state = { trace, parentTrace };
  let timers = [];
  const blank = { percent: null, bytes: 0, items: 0, itemsTotal: 0, expectedMs: 0 };

  const stop = () => timers.forEach(clearTimeout);
  const over = () => /ready|error|retry/.test(state.status);
  function set(patch) {
    state = { ...state, ...patch };
    const { percent, items, itemsTotal, expectedMs } = state;
    state.detail = percent !== null ? `${percent}%`
      : itemsTotal > 0 ? `${items} of ${itemsTotal} files`
        : expectedMs > 0 ? `usually about ${Math.ceil(expectedMs / 1000)} s` : '';
    onChange?.(state);
    return state;
  }
  const incident = (status, errorClass) => set({ status, errorClass, at: Date.now(), code: encodePhotoCode({ ...state, errorClass }) });
  function moved(patch) {
    stop();
    set({ ...calm, ...patch });
    const limit = limits?.[state.stage] ?? STAGE_LIMITS_MS[state.stage];
    const [slow, stuck] = limit.map ? limit : [limit / 2, limit];
    timers = [setTimeout(incident, slow, 'slow', 'stalled'), setTimeout(incident, stuck, 'stuck', 'stalled')];
    return state;
  }
  const enter = (stage, { label = LABELS[stage], expectedMs } = {}) => moved({ ...blank, stage, expectedMs, text: label });

  enter('connect');
  return {
    trace,
    state: () => state,
    stage: (name, options) => (over() || ORDER.indexOf(name) <= ORDER.indexOf(state.stage) ? state : enter(name, options)),
    progress({ bytes = 0, bytesTotal, items = 0, itemsTotal = state.itemsTotal }) {
      if (over() || !(bytes > state.bytes || items > state.items)) return state;
      const most = Math.max(bytes, state.bytes);
      return moved({
        bytes: most, items: Math.max(items, state.items), itemsTotal,
        percent: bytesTotal > 0 ? Math.max(state.percent, Math.min(100, Math.floor(100 * most / bytesTotal))) : state.percent,
      });
    },
    ready() {
      stop();
      return over() ? state : set({ ...calm, ...blank, stage: 'ready', status: 'ready', text: 'Ready' });
    },
    fail(errorClass = 'unknown') {
      stop();
      return over() ? state : incident('error', errorClass);
    },
    retry(options) {
      stop();
      set({ status: 'retry' });
      return createLoadTracker({ limits, onChange, ...options, parentTrace: trace });
    },
    dispose: stop,
  };
}
