import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { commonsRequest } from '../../components/commonsIdentity.js';
import { memberUrl } from '../fridgeContent.js';
import { CATALOG_PATH, parseCatalog, posterPaths } from './catalog.js';
import { fetchSidecarText } from './useVodMeta.js';

const PRIORITY_WARM_BATCH = 30;
const WARM_BATCH = 200;
const POLL_MS = 3000;
const MAX_POLLS = 40;
const REFRESH_MS = 60_000;
const NOTHING = { status: 'none', catalog: null, base: '', hot: new Set(), known: new Set(), settled: true };

const hotPaths = (members) => new Set(members.filter((member) => member.state === 'hot').map((member) => member.path));

function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function prioritizedPosters(catalog, listed) {
  const priorityRails = new Set(catalog.rails.slice(0, 2).map((rail) => rail.id));
  const priority = [];
  const seen = new Set();
  const add = (posterPath, target) => {
    if (!posterPath || seen.has(posterPath) || !listed.has(posterPath)) return;
    seen.add(posterPath);
    target.push(posterPath);
  };
  for (const title of catalog.libraries.values()) add(title.posterPath, priority);
  for (const title of catalog.shows.values()) {
    if (priorityRails.has(title.rail)) add(title.posterPath, priority);
  }
  for (const title of catalog.movies) {
    if (priorityRails.has(title.rail)) add(title.posterPath, priority);
  }
  const rest = [];
  for (const posterPath of posterPaths(catalog)) add(posterPath, rest);
  return { needed: [...priority, ...rest], priorityCount: priority.length };
}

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
      const [text, base] = await Promise.all([
        fetchSidecarText(libraryId, CATALOG_PATH, signal),
        ticket(libraryId).catch(() => ''),
      ]);
      if (signal.aborted) return;
      const catalog = text === null ? null : parseCatalog(text);
      if (!catalog) {
        update({ ...NOTHING, status: 'failed' });
        return;
      }
      const listed = new Map(members.map((member) => [member.path, member]));
      const { needed, priorityCount } = prioritizedPosters(catalog, listed);
      let hot = hotPaths(members);
      const missing = () => needed.filter((poster) => !hot.has(poster));
      update({ status: 'ready', catalog, base, hot, known: new Set(needed), settled: !base || missing().length === 0 });
      if (!base || signal.aborted) return;

      const coldPriority = needed.slice(0, priorityCount).filter((poster) => listed.get(poster).state === 'cold');
      const coldRest = needed.slice(priorityCount).filter((poster) => listed.get(poster).state === 'cold');
      const batches = [];
      for (let at = 0; at < coldPriority.length; at += PRIORITY_WARM_BATCH) {
        batches.push(coldPriority.slice(at, at + PRIORITY_WARM_BATCH));
      }
      for (let at = 0; at < coldRest.length; at += WARM_BATCH) {
        batches.push(coldRest.slice(at, at + WARM_BATCH));
      }
      for (const batch of batches) {
        if (signal.aborted) break;
        try {
          await commonsRequest(`${path}/warm`, { method: 'POST', body: { paths: batch } });
        } catch {
          break;
        }
      }
      for (let poll = 0; poll < MAX_POLLS && missing().length > 0; poll += 1) {
        await wait(POLL_MS, signal);
        if (signal.aborted) return;
        const page = await commonsRequest(`${path}/members`).catch(() => null);
        if (!page) break;
        const nextHot = hotPaths(page.members || []);
        if (!sameSet(hot, nextHot)) {
          hot = nextHot;
          update({ hot });
        }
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
