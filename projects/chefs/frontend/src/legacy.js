const commons = 'https://cozycommons.dev';
const marker = 'chefs.legacy-imported';
const keys = new Set(['chefs.roast', 'chefs.roast.cook', 'chefs.roast.cooks', 'chefs.roast.oven',
  'sousvide.steak', 'sousvide.cook', 'sousvide.log', 'sousvide.cooks', 'sousvide.calibration']);
let bridge;
let id = 0;

function openBridge() {
  bridge ??= new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.title = 'Cozy Chefs account compatibility';
    frame.src = `${commons}/chefs-compat`;
    const timeout = setTimeout(() => { cleanup(); frame.remove(); bridge = undefined; reject(new Error('Commons is unavailable.')); }, 3000);
    const ready = (event) => {
      if (event.origin !== commons || event.source !== frame.contentWindow || event.data?.type !== 'chefs-ready') return;
      cleanup();
      resolve(event.source);
    };
    function cleanup() { clearTimeout(timeout); window.removeEventListener('message', ready); }
    window.addEventListener('message', ready);
    document.body.append(frame);
  });
  return bridge;
}

export const canBridge = () => location.hostname === 'chefs.cozycommons.dev' && window.parent === window
  && !new URLSearchParams(location.search).has('__canvas_fixture');

export async function legacy(operation, args = {}) {
  if (!canBridge()) throw new Error('Commons is unavailable.');
  const target = await openBridge();
  return new Promise((resolve, reject) => {
    const requestId = ++id;
    const timeout = setTimeout(() => { cleanup(); reject(new Error('Commons is unavailable.')); }, 10_000);
    const reply = (event) => {
      const { type, id: responseId, value, error } = event.data ?? {};
      if (event.origin !== commons || event.source !== target || type !== 'chefs-response' || responseId !== requestId) return;
      cleanup();
      if (error) reject(new Error(error));
      else resolve(value);
    };
    function cleanup() { clearTimeout(timeout); window.removeEventListener('message', reply); }
    window.addEventListener('message', reply);
    target.postMessage({ ...args, type: 'chefs-request', id: requestId, operation }, commons);
  });
}

export async function restoreLegacyPreferences() {
  if (!canBridge()) return;
  try {
    if (localStorage.getItem(marker)) return;
    const state = await legacy('storage');
    for (const [key, value] of Object.entries(state)) {
      if (keys.has(key) && typeof value === 'string' && value.length <= 1_000_000 && localStorage.getItem(key) === null) {
        localStorage.setItem(key, value);
      }
    }
    localStorage.setItem(marker, '1');
  } catch { /* keep local settings if the old site or browser storage is unavailable */ }
}
