import {createPerfClient} from '@cozy/perf/client.mjs';
import {documentKind} from '../../csp.js';
import {buildSha} from './incident.js';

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
    close: () => client?.close(),
  };
}

export const sender = createSender(import.meta.env.VITE_PERF_INGEST_URL);
