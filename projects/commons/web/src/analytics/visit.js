// One visit is shared by the tabs of a site and ends after 30 minutes without activity. Cozy Apps import this file too.
const KEY = 'cc_analytics_session_v1';
const EXPIRES = 30 * 60 * 1000;
let fallback;

export function sessionForActivity(now = Date.now()) {
  let record;
  try { record = JSON.parse(localStorage.getItem(KEY)) || fallback; } catch { record = fallback; }
  if (!record?.id || !Number.isFinite(record.last) || now - record.last >= EXPIRES || now < record.last) {
    record = { id: crypto.randomUUID(), last: now };
  }
  record.last = now;
  fallback = record;
  try { localStorage.setItem(KEY, JSON.stringify(record)); } catch { /* Storage is optional. */ }
  return record.id;
}

/** The version 1 event that `POST /track/events` takes. */
export async function eventFor({ eventId = crypto.randomUUID(), project, eventType = 'action', eventName, path = window.location.pathname, metadata = {} }) {
  const sessionId = navigator.locks
    ? await navigator.locks.request(KEY, () => sessionForActivity())
    : sessionForActivity();
  return { schema_version: 1, event_id: eventId, project, event_type: eventType, event_name: eventName, session_id: sessionId, path,
    metadata: navigator.webdriver ? { ...metadata, automated: true } : metadata };
}
