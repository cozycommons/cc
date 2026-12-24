import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { commonsRequest } from '../../components/commonsIdentity.js';
import { memberUrl } from '../fridgeContent.js';
import { CATALOG_PATH, parseCatalog, posterPaths } from './catalog.js';
import { fetchSidecarText } from './useVodMeta.js';

const WARM_BATCH = 200;
const POLL_MS = 3000;
const MAX_POLLS = 40;
const REFRESH_MS = 60_000;
const NOTHING = { status: 'none', catalog: null, base: '', hot: new Set(), known: new Set(), settled: true };

const hotPaths = (members) => new Set(members.filter((member) => member.state === 'hot').map((member) => member.path));

function wait(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

export function useArtwork(libraryId, members, ticket) {
  const [state, setState] = useState(NOTHING);
  const refreshedAt = useRef(0);

  useEffect(() => {
    if (!libraryId || !members) {
      setState(NOTHING);
      return undefined;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const path = `/fridge/library/${encodeURIComponent(libraryId)}`;
    const update = (next) => { if (!signal.aborted) setState((current) => ({ ...current, ...next })); };

    const load = async () => {
      setState({ ...NOTHING, status: 'loading', settled: false });
      const text = await fetchSidecarText(libraryId, CATALOG_PATH, signal);
      if (signal.aborted) return;
      const catalog = text === null ? null : parseCatalog(text);
      if (!catalog) {
        update({ ...NOTHING, status: 'failed' });
        return;
      }
      const listed = new Map(members.map((member) => [member.path, member]));
      const needed = posterPaths(catalog).filter((poster) => listed.has(poster));
      const base = await ticket(libraryId).catch(() => '');
      let hot = hotPaths(members);
      const missing = () => needed.filter((poster) => !hot.has(poster));
      update({ status: 'ready', catalog, base, hot, known: new Set(needed), settled: !base || missing().length === 0 });
      if (!base || signal.aborted) return;

      const cold = needed.filter((poster) => listed.get(poster).state === 'cold');
      for (let at = 0; at < cold.length && !signal.aborted; at += WARM_BATCH) {
        try {
          await commonsRequest(`${path}/warm`, { method: 'POST', body: { paths: cold.slice(at, at + WARM_BATCH) } });
        } catch {
          break;
        }
      }
      for (let poll = 0; poll < MAX_POLLS && missing().length > 0; poll += 1) {
        await wait(POLL_MS, signal);
        if (signal.aborted) return;
        const page = await commonsRequest(`${path}/members`).catch(() => null);
        if (!page) break;
        hot = hotPaths(page.members || []);
        update({ hot });
      }
      update({ settled: true });
    };
    load();
    return () => controller.abort();
  }, [libraryId, members, ticket]);

  const { base, hot, known, settled } = state;
  const poster = useCallback((posterPath) => {
    if (!posterPath || !known.has(posterPath)) return { url: '', pending: false };
    const url = hot.has(posterPath) ? memberUrl(base, posterPath) || '' : '';
    return { url, pending: !url && !settled };
  }, [base, hot, known, settled]);

  const refresh = useCallback(() => {
    if (!libraryId || Date.now() - refreshedAt.current < REFRESH_MS) return;
    refreshedAt.current = Date.now();
    ticket(libraryId, { fresh: true }).then((next) => setState((current) => ({ ...current, base: next })), () => {});
  }, [libraryId, ticket]);

  return useMemo(
    () => ({ status: state.status, catalog: state.catalog, poster, refresh }),
    [state.status, state.catalog, poster, refresh],
  );
}
