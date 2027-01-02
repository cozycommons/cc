import {createPerfClient} from '@cozy/perf/client.mjs';
import {documentKind} from '../../csp.js';
import {isAutomated} from './automated.js';
import {buildSha} from './incident.js';

const OUTBOX = 'cozy.perf.outbox.v1';
// The pages with a strict connect-src. Their events wait in storage for the next page that may send.
const SILENT = ['credentials', 'fridge'];
// Canvas screen previews freeze the clock and mount synthetic failure states, so they must never emit or queue Perf events.
const isCanvas = () => documentKind(window.location.pathname) === 'canvas' || Boolean(window.location.search?.includes('__canvas_fixture='));

// An automated browser sends nothing, and leaves what a person's visit kept in storage for their next one. Even one event of
// its own would take the whole outbox with it.
const isQuiet = () => isCanvas() || isAutomated();

// The entry chunk holds this file for the chunk error screen, so what only load reports need is in perfReports.js.
export function createSender(endpoint) {
  let client = null;
  let ticketSource = null;
  const waiting = () => [].concat(JSON.parse(localStorage.getItem(OUTBOX)) ?? []);
  const connect = () => {
    client ??= createPerfClient({
      endpoint: SILENT.includes(documentKind(window.location.pathname)) ? null : endpoint, app: 'commons', build: buildSha() || undefined,
      getTicket: () => ticketSource?.(),
    });
    return client;
  };
  return {
    on: Boolean(endpoint),
    useTickets(source) { ticketSource = source; },
    emit(event) {
      if (!endpoint || isQuiet()) return;
      try {
        // The client keeps the newest 20 whatever they are, so without a network a good load makes room for a failure.
        const held = waiting();
        const good = held.length < 20 ? -1 : held.findIndex(({status}) => status === 'ready');
        if (good >= 0) localStorage.setItem(OUTBOX, JSON.stringify(held.filter((_, at) => at !== good)));
        void connect().emit(event);
      } catch {
        // Telemetry never disrupts the page.
      }
    },
    flush() {
      try {
        if (endpoint && !isQuiet() && waiting().length) void connect().flush();
      } catch {
        // Telemetry never disrupts the page.
      }
    },
    // A page that closes has no time to wait for a ticket. What is kept still goes again later, and counts once.
    leave() {
      if (!endpoint || isQuiet() || SILENT.includes(documentKind(window.location.pathname))) return;
      try {
        const events = waiting().slice(-4);
        const pack = () => JSON.stringify({v: 1, events});
        while (events.length && pack().length > 4096) events.shift();
        if (events.length) navigator.sendBeacon(endpoint, pack());
      } catch {
        // Telemetry never disrupts the page.
      }
    },
    close: () => client?.close(),
  };
}

export const sender = createSender(import.meta.env.VITE_PERF_INGEST_URL);

if (sender.on) window.addEventListener('pagehide', sender.leave);
