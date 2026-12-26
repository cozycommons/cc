import {buildSha} from './incident.js';

export function makeLaunchId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : ((r & 0x3) | 0x8)).toString(16);
  });
}

function connectionType() {
  try {
    const type = navigator?.connection?.effectiveType;
    return ['4g', '3g', '2g', 'slow-2g'].includes(type) ? type : 'unknown';
  } catch {
    return 'unknown';
  }
}

function browserLabel() {
  try {
    const ua = navigator?.userAgent || '';
    const match = /(Edg|OPR|Firefox)\/(\d+)/.exec(ua) || /(Chrome|CriOS|FxiOS)\/(\d+)/.exec(ua)
      || /(Version)\/(\d+).*Safari/.exec(ua);
    if (!match) return undefined;
    const names = {Edg: 'Edge', OPR: 'Opera', CriOS: 'Chrome iOS', FxiOS: 'Firefox iOS', Version: 'Safari'};
    return `${names[match[1]] ?? match[1]} ${match[2]}`;
  } catch {
    return undefined;
  }
}

export function navigationType() {
  try {
    const type = performance?.getEntriesByType?.('navigation')?.[0]?.type;
    if (['navigate', 'reload', 'back_forward', 'prerender'].includes(type)) return type;
  } catch {
    // Ignore restricted performance APIs.
  }
  return 'unknown';
}

export const packageDigest = (version) => (/^[0-9a-f]{64}$/.test(version || '') ? version : null);

// Drops empty fields: the API takes a missing value, but not a null one it does not expect.
export function postLoadReport({api, token, report}) {
  if (!token) return;
  const body = Object.entries({connection: connectionType(), browser: browserLabel(), build: buildSha(), ...report})
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([key, value]) => [key, key.endsWith('_ms') ? Math.round(Math.min(300_000, Math.max(0, value))) : value]);
  try {
    void fetch(`${api}/arcade/telemetry/load`, {
      method: 'POST',
      keepalive: true,
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + token},
      body: JSON.stringify(Object.fromEntries(body)),
    }).catch(() => {});
  } catch {
    // Telemetry never disrupts gameplay.
  }
}
