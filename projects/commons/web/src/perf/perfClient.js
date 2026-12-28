import {createPerfClient} from '@cozy/perf/client.mjs';
import {documentKind} from '../../csp.js';
import {buildSha} from './incident.js';

const OUTBOX = 'cozy.perf.outbox.v1';
// The pages with a strict connect-src. Their events wait in storage for the next page that may send.
const SILENT = ['credentials', 'fridge'];

// The entry chunk holds this file for the chunk error screen, so what only load reports need is in perfReports.js.
export function createSender(endpoint) {
  let client = null;
  let ticketSource = null;
  return {
    on: Boolean(endpoint),
    useTickets(source) { ticketSource = source; },
    emit(event) {
      if (!endpoint) return;
      try {
        client ??= createPerfClient({
          endpoint: SILENT.includes(documentKind(window.location.pathname)) ? null : endpoint, app: 'commons', build: buildSha() || undefined,
          getTicket: () => ticketSource?.(),
        });
        void client.emit(event);
      } catch {
        // Telemetry never disrupts the page.
      }
    },
    // A page that closes has no time to wait for a ticket. What is kept still goes again later, and counts once.
    leave() {
      if (!endpoint || SILENT.includes(documentKind(window.location.pathname))) return;
      try {
        const events = [].concat(JSON.parse(localStorage.getItem(OUTBOX)) ?? []).slice(-4);
        if (events.length) navigator.sendBeacon(endpoint, JSON.stringify({v: 1, events}));
      } catch {
        // Telemetry never disrupts the page.
      }
    },
    close: () => client?.close(),
  };
}

export const sender = createSender(import.meta.env.VITE_PERF_INGEST_URL);

if (sender.on) window.addEventListener('pagehide', sender.leave);
