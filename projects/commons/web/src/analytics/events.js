import { mayHaveSession } from '../auth/authHint.js';
import { optionalImport } from '../optionalImport.js';
import { resolveRuntimeServiceUrl } from '../runtimeConfig.js';
import { eventFor } from './visit.js';

let pending = Promise.resolve();

export function projectForPath(path) {
  if (path === '/') return 'commons';
  return ['dice', 'trips', 'crowdset', 'fantasy'].find((project) => path === `/${project}` || path.startsWith(`/${project}/`)) || null;
}

export function trackEvent({ project, eventType, eventName, path = window.location.pathname, metadata }) {
  const eventId = crypto.randomUUID();
  const report = async () => {
    try {
      const event = await eventFor({ eventId, project, eventType, eventName, path, metadata });
      let session;
      if (mayHaveSession()) {
        const { getClient } = await optionalImport(() => import('../supabase.js'));
        ({ data: { session } = {} } = await getClient().auth.getSession());
      }
      const headers = { 'Content-Type': 'application/json' };
      if (session?.access_token) headers.Authorization = `Bearer ${session.access_token}`;
      await fetch(`${resolveRuntimeServiceUrl(import.meta.env.VITE_API_URL)}/track/events`, { method: 'POST', headers, body: JSON.stringify(event), keepalive: true, signal: AbortSignal.timeout(5000) });
    } catch { /* Telemetry must not affect product behavior. */ }
  };
  pending = pending.then(report, report);
  return pending;
}
