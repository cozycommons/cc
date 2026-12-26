import React, { Suspense, lazy, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Monitor, Moon, Shuffle, Sun, Video, VideoOff } from 'lucide-react';
import SiteHeader from '../components/SiteHeader.jsx';
import { useAccountKey } from '../auth/sessionSync.js';
import { commonsRequest, signInToCommons, useCommonsIdentity } from '../components/commonsIdentity.js';
import FridgeCache from './FridgeCache.jsx';
import LibraryFiles from './LibraryFiles.jsx';
import {
  NO_CONTENT_ORIGIN,
  displayTitle,
  formatBytes,
  isAppOwnedLibrary,
  libraryTitle,
  openEntry,
  problem,
} from './fridgeContent.js';
import HeroSpotlight from './vod/HeroSpotlight.jsx';
import { CatalogLoader, LibraryProbe } from './vod/LibraryProbe.jsx';
import MediaTile from './vod/MediaTile.jsx';
import PosterCard from './vod/PosterCard.jsx';
import PosterRail from './vod/PosterRail.jsx';
import SearchBox from './vod/SearchBox.jsx';
import SearchHits from './vod/SearchHits.jsx';
import VodCard from './vod/VodCard.jsx';
import VodShelf from './vod/VodShelf.jsx';
import { ARTWORK_LABEL, buildCatalog, episodeIndex, isArtworkPack, searchTitles } from './vod/catalog.js';
import { isLiveSet, presentLibrary, presentPlayable } from './vod/present.js';
import { driveUrl, hasScreening } from './vod/screening.js';
import { useArtwork } from './vod/useArtwork.js';
import { buildHeroSlides, pickSurprise } from './vod/vodDiscovery.js';
import { clearResume, listUnfinished, readResumeStore, toggleWatched } from './vod/vodResume.js';
import {
  SORTS,
  libraryHits,
  libraryText,
  matchesWords,
  normalizeText,
  searchHits,
  searchWords,
  sortLibraries,
  stateBadge,
  videosOf,
} from './vod/vodSearch.js';
import { useLivePreviewPref } from './vod/vodLivePreview.js';
import { useRecentSearches } from './vod/vodSearchHistory.js';
import { useFridgeTheme } from './vod/vodTheme.js';
import { useWatchlist, watchlistKeyForLibrary, watchlistKeyForTitle } from './vod/vodWatchlist.js';
import '@cozy/design-system/cozy-wabi/components.css';
import '../account/account.css';
import './fridge.css';

const BrowseTitles = lazy(() => import('./vod/BrowseTitles.jsx'));
const FridgeMetrics = lazy(() => import('./FridgeMetrics.jsx'));
const FridgeSharing = lazy(() => import('./FridgeSharing.jsx'));
const FridgeShares = lazy(() => import('./FridgeShares.jsx'));
const SortSelect = lazy(() => import('./vod/SortSelect.jsx'));
const TitleDialog = lazy(() => import('./vod/TitleDialog.jsx'));
const VodTheater = lazy(() => import('./vod/VodTheater.jsx'));

const KINDS = { media: 'Media', site: 'Site', game: 'Game' };
const VIEWS = { home: 'Home', shows: 'Shows', movies: 'Movies', live: 'Live Sets', files: 'All Files', sharing: 'Sharing' };
const THEME_NEXT_LABEL = {
  system: 'Theme: System (switch to dark)',
  dark: 'Theme: Dark (switch to light)',
  light: 'Theme: Light (switch to system)',
};
const THEME_TITLE = { system: 'Theme: System', dark: 'Theme: Dark', light: 'Theme: Light' };
const HERO_CANDIDATES = 5;
const CONTINUE_LIMIT = 8;
const RAIL_LIMIT = 24;
const TIME_PARAM_RE = /^\d{1,6}$/;

const fridgeParams = (params) => new URLSearchParams(Object.entries(params).filter(([, value]) => value));

function cacheMeter({ used_bytes: used, cap_bytes: cap }) {
  const [amount, unit] = formatBytes(used).split(' ');
  const limit = formatBytes(cap);
  return limit.endsWith(` ${unit}`) ? `${amount} / ${limit}` : `${amount} ${unit} / ${limit}`;
}

export function useTickets() {
  const tickets = useRef(new Map());
  const inflight = useRef(new Map());

  return useCallback(async (libraryId, options = {}) => {
    const fresh = Boolean(options?.fresh);
    if (!fresh) {
      const held = tickets.current.get(libraryId);
      if (held && Date.parse(held.expires_at) - Date.now() > 60_000) return held.base_url;
      const pending = inflight.current.get(libraryId);
      if (pending) return pending;
    }
    const request = commonsRequest(`/fridge/library/${encodeURIComponent(libraryId)}/ticket`, { method: 'POST', body: {} })
      .then((issued) => {
        tickets.current.set(libraryId, issued);
        return issued.base_url;
      })
      .finally(() => {
        inflight.current.delete(libraryId);
      });
    inflight.current.set(libraryId, request);
    return request;
  }, []);
}

function SiteMembers({ item, onOpenEntry }) {
  const [pages, setPages] = useState([]);
  const [next, setNext] = useState(null);
  const [error, setError] = useState('');

  const fetchPage = useCallback(
    (cursor) => commonsRequest(`/fridge/library/${encodeURIComponent(item.library_id)}/members${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`),
    [item.library_id],
  );

  const loadMore = useCallback(async (cursor) => {
    setError('');
    try {
      const page = await fetchPage(cursor);
      setPages((existing) => [...(cursor ? existing : []), { cursor, members: page.members || [] }]);
      setNext(page.next || null);
    } catch (err) {
      setError(problem(err));
    }
  }, [fetchPage]);

  useEffect(() => { loadMore(''); }, [loadMore]);

  const members = useMemo(() => pages.flatMap((page) => page.members), [pages]);

  return (
    <div className="cc-fridge-members">
      <div className="cc-account-confirm">
        <button type="button" className="cc-button cc-button--primary" onClick={() => onOpenEntry(item)}>
          Open {libraryTitle(item.label)} in a new tab
        </button>
      </div>
      {error && <p role="alert" className="cc-notice cc-notice--error">{error}</p>}
      <LibraryFiles
        item={item}
        members={members}
        videoCount={0}
        currentPath={null}
        onOpenMember={() => {}}
        next={next}
        onLoadMore={loadMore}
      />
    </div>
  );
}

function CompactRows({ title, items, selectedId, sharingId, onToggle, onShare, buttonRefs }) {
  if (items.length === 0) return null;
  return (
    <div className="fridge-group">
      <h3>{title}</h3>
      <ul className="cc-account-connections">
        {items.map((item) => {
          const shown = displayTitle(item, null);
          return (
            <li key={item.library_id} className="cc-account-connection">
              <div>
                <strong>{shown}</strong>
                <span className="cc-account-muted">
                  {' '}· {KINDS[item.kind] || item.kind} · {formatBytes(item.bytes)} · {item.member_count} {item.member_count === 1 ? 'file' : 'files'}
                  {item.shared ? ` · Shared${item.owner_name ? ` by ${item.owner_name}` : ''}` : ''}
                </span>
              </div>
              <div className="cc-fridge-actions">
                {!item.shared && (
                  <button
                    type="button"
                    className="cc-button cc-button--ghost"
                    aria-expanded={sharingId === item.library_id}
                    aria-label={`${sharingId === item.library_id ? 'Hide sharing for' : 'Share'} ${shown}`}
                    onClick={() => onShare(item)}
                  >
                    Share
                  </button>
                )}
                <button
                  ref={(el) => {
                    if (el) buttonRefs.current.set(item.library_id, el);
                    else buttonRefs.current.delete(item.library_id);
                  }}
                  type="button"
                  className="cc-button cc-button--secondary"
                  aria-expanded={selectedId === item.library_id}
                  aria-label={`${selectedId === item.library_id ? 'Hide' : 'Browse'} ${shown}`}
                  onClick={() => onToggle(item)}
                >
                  {selectedId === item.library_id ? 'Hide' : 'Browse'}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export default function FridgeLibrary() {
  const { status, user } = useCommonsIdentity();
  return <Library key={useAccountKey(user?.id)} status={status} />;
}

function Library({ status }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const ticket = useTickets();
  const watchlist = useWatchlist();
  const recentSearches = useRecentSearches();
  const livePreview = useLivePreviewPref();
  const { theme, cycleTheme } = useFridgeTheme();

  const [published, setPublished] = useState(null);
  const [libraryError, setLibraryError] = useState('');
  const [notice, setNotice] = useState('');
  const [cache, setCache] = useState(null);
  const [cacheError, setCacheError] = useState('');
  const [signInError, setSignInError] = useState('');

  const [selectedId, setSelectedId] = useState(() => searchParams.get('library'));
  const [initialFile, setInitialFile] = useState(() => searchParams.get('file') || null);
  const [initialTime, setInitialTime] = useState(() => {
    const raw = searchParams.get('t');
    return raw && TIME_PARAM_RE.test(raw) ? Number(raw) : null;
  });
  const [initialAutoStart, setInitialAutoStart] = useState(false);
  const [sharingItem, setSharingItem] = useState(null);
  const [vodMeta, setVodMeta] = useState({});
  const [catalogs, setCatalogs] = useState({});
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [searchReady, setSearchReady] = useState(false);
  const [searchFilter, setSearchFilter] = useState('all');
  const [sort, setSort] = useState('recent');
  const [history, setHistory] = useState(readResumeStore);
  const [openCount, setOpenCount] = useState(0);
  const [surprisePool, setSurprisePool] = useState(null);

  const cardRefs = useRef(new Map());
  const refCallbacksRef = useRef(new Map());
  const returnKeyRef = useRef(null);
  const dialogPushedRef = useRef(false);
  const pageRef = useRef(null);
  const mainRef = useRef(null);

  useEffect(() => {
    document.body.classList.add('cc-account-body', 'fridge-body');
    const previous = document.title;
    document.title = 'Fridge · Cozy Commons';
    return () => {
      document.body.classList.remove('cc-account-body', 'fridge-body');
      document.title = previous;
    };
  }, []);

  const refreshHistory = useCallback(() => {
    setHistory(readResumeStore());
  }, []);

  const loadLibrary = useCallback(async () => {
    setLibraryError('');
    try {
      const listed = (await commonsRequest('/fridge/library')).items || [];
      setPublished(listed);
    } catch (err) {
      setLibraryError(problem(err));
    }
  }, []);

  const loadCache = useCallback(async () => {
    setCacheError('');
    try {
      const data = await commonsRequest('/fridge/cache');
      setCache(data);
      return data;
    } catch (err) {
      setCacheError(problem(err));
      return null;
    }
  }, []);

  useEffect(() => {
    if (status !== 'signed-in') return;
    loadLibrary();
    loadCache();
  }, [status, loadLibrary, loadCache]);

  const urlLibraryId = searchParams.get('library');
  const urlFile = searchParams.get('file');
  const urlTimeRaw = searchParams.get('t');

  useEffect(() => {
    if (urlLibraryId) {
      setSelectedId(urlLibraryId);
      if (urlFile) setInitialFile(urlFile);
      if (urlTimeRaw && TIME_PARAM_RE.test(urlTimeRaw)) setInitialTime(Number(urlTimeRaw));
    } else {
      setSelectedId(null);
    }
  }, [urlLibraryId, urlFile, urlTimeRaw]);

  useEffect(() => { refreshHistory(); }, [selectedId, refreshHistory]);

  const artworkItem = useMemo(() => {
    const packs = (published || []).filter((entry) => isArtworkPack(vodMeta[entry.library_id]?.members));
    return packs.find((entry) => !entry.shared) || packs[0] || null;
  }, [published, vodMeta]);
  const artworkId = artworkItem?.library_id || null;
  const artwork = useArtwork(artworkId, artworkId ? vodMeta[artworkId].members : null, ticket);
  const items = useMemo(
    () => published?.filter((entry) => entry.label !== ARTWORK_LABEL && entry.library_id !== artworkId) || null,
    [published, artworkId],
  );
  const packIds = useMemo(
    () => (published || []).filter((entry) => entry.label === ARTWORK_LABEL).map((entry) => entry.library_id),
    [published],
  );
  const artworkLoading = artwork.status === 'loading' || packIds.some((id) => !vodMeta[id]);

  const detailsOf = useCallback((item) => artwork.catalog?.libraries.get(item.label) || null, [artwork.catalog]);

  const labels = useMemo(() => Object.fromEntries((items || []).map((entry) => [
    entry.library_id,
    displayTitle(entry, vodMeta[entry.library_id]?.manifest || detailsOf(entry)),
  ])), [items, vodMeta, detailsOf]);

  const vodItems = useMemo(
    () => (items || []).filter((entry) => entry.kind === 'media' && !isAppOwnedLibrary(entry)),
    [items],
  );
  const appItems = useMemo(
    () => (items || []).filter((entry) => isAppOwnedLibrary(entry)),
    [items],
  );
  const otherItems = useMemo(
    () => (items || []).filter((entry) => entry.kind !== 'media' && !isAppOwnedLibrary(entry)),
    [items],
  );

  const rememberMeta = useCallback((libraryId, meta) => {
    setVodMeta((current) => (current[libraryId] === meta ? current : { ...current, [libraryId]: meta }));
  }, []);

  const rememberCatalog = useCallback((libraryId, entries) => {
    setCatalogs((current) => ({ ...current, [libraryId]: { entries } }));
  }, []);

  const chosen = useMemo(
    () => (items || []).find((entry) => entry.library_id === selectedId) || null,
    [items, selectedId],
  );
  const watching = chosen?.kind === 'media';
  const unknownDeepLink = Boolean(items && selectedId && !chosen);

  const catalogItems = useMemo(
    () => (items || []).filter((entry) => entry.kind === 'media' && hasScreening(vodMeta[entry.library_id]?.members)),
    [items, vodMeta],
  );
  const multiTitleLibraryIds = useMemo(
    () => new Set(catalogItems.map((entry) => entry.library_id)),
    [catalogItems],
  );

  const deferredQuery = useDeferredValue(query);
  const words = useMemo(() => searchWords(deferredQuery), [deferredQuery]);
  const searching = words.length > 0;

  useEffect(() => {
    setSearchFilter('all');
  }, [deferredQuery]);

  const unfinished = useMemo(() => {
    const mediaIds = (items || []).filter((entry) => entry.kind === 'media').map((entry) => entry.library_id);
    return listUnfinished(history, mediaIds, multiTitleLibraryIds);
  }, [items, history, multiTitleLibraryIds]);

  const recentVods = useMemo(() => sortLibraries(vodItems, 'recent', {}, {}), [vodItems]);
  const newest = useMemo(() => recentVods.slice(0, HERO_CANDIDATES), [recentVods]);

  const priorityProbeSet = useMemo(() => {
    const isLessonPack = (entry) => libraryTitle(entry.label) !== entry.label;
    return new Set([
      ...packIds,
      ...(artworkId ? [artworkId] : []),
      ...(published || [])
        .filter((entry) => entry.kind === 'media' && isAppOwnedLibrary(entry) && !isLessonPack(entry))
        .map((entry) => entry.library_id),
    ]);
  }, [packIds, artworkId, published]);

  const probeIds = useMemo(() => {
    if (!items) return [];
    const media = items.filter((entry) => entry.kind === 'media');
    if (searchReady) return [...new Set([...priorityProbeSet, ...media.map((entry) => entry.library_id)])];
    return [...new Set([
      ...priorityProbeSet,
      ...newest.map((entry) => entry.library_id),
      ...unfinished.slice(0, CONTINUE_LIMIT + 1).map((entry) => entry.libraryId),
      ...vodItems.filter(detailsOf).map((entry) => entry.library_id),
    ])];
  }, [items, priorityProbeSet, newest, unfinished, searchReady, vodItems, detailsOf]);

  const screenings = useMemo(
    () => catalogItems
      .filter((item) => catalogs[item.library_id]?.entries)
      .map((item) => ({ item, entries: catalogs[item.library_id].entries })),
    [catalogItems, catalogs],
  );
  const catalogsLoading = catalogItems.some((item) => !catalogs[item.library_id])
    || (catalogItems.length === 0 && appItems.some((item) => probeIds.includes(item.library_id) && !vodMeta[item.library_id]));
  const catalogsFailed = catalogItems.some((item) => catalogs[item.library_id]?.entries === null);

  // Stabilize rail libraries so buildCatalog does not re-run on unrelated vodMeta probes
  const railLibraryKey = vodItems
    .flatMap((item) => {
      const details = detailsOf(item);
      if (!details?.rail) return [];
      const count = videosOf(vodMeta[item.library_id]?.members).length;
      return [`${item.library_id}:${count}`];
    })
    .join('|');

  const railLibraries = useMemo(() => vodItems.flatMap((item) => {
    const details = detailsOf(item);
    return details?.rail ? [{ item, details, episodeCount: videosOf(vodMeta[item.library_id]?.members).length }] : [];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [vodItems, detailsOf, railLibraryKey]);

  const catalog = useMemo(() => buildCatalog({
    screenings,
    artwork: artwork.catalog,
    libraries: railLibraries,
  }), [screenings, artwork.catalog, railLibraries]);
  const titlesPending = catalogsLoading || (catalogItems.length > 0 && artworkLoading);

  const liveItems = useMemo(
    () => vodItems.filter((item) => isLiveSet(item, vodMeta[item.library_id]?.manifest, detailsOf(item))),
    [vodItems, vodMeta, detailsOf],
  );

  const views = [
    'home',
    catalog.shows.length > 0 && 'shows',
    catalog.movies.length > 0 && 'movies',
    liveItems.length > 0 && 'live',
    items?.length > 0 && 'files',
    items?.some((entry) => !entry.shared) && 'sharing',
  ].filter(Boolean);
  const wantedView = searchParams.get('view');
  const view = Object.hasOwn(VIEWS, wantedView || '') && (views.includes(wantedView) || titlesPending || !items) ? wantedView : 'home';
  const railId = searchParams.get('rail');
  const rail = (view === 'movies' || view === 'shows') && catalog.rails.find(({ id }) => id === railId);
  const place = useMemo(() => ({ view: view === 'home' ? null : view, rail: rail ? rail.id : null }), [view, rail]);
  const openTitleSlug = searchParams.get('title');
  const openTitle = titlesPending ? null : catalog.bySlug.get(openTitleSlug) || null;

  useEffect(() => {
    if (!openTitleSlug) setSurprisePool(null);
  }, [openTitleSlug]);

  const describe = useCallback((item, path, manifest = null) => {
    const playable = catalog.playables.find((entry) => entry.item.library_id === item.library_id && entry.path === path);
    if (playable) return presentPlayable(playable, artwork);
    const meta = vodMeta[item.library_id];
    return presentLibrary({ item, path, meta: manifest ? { ...meta, manifest } : meta, details: detailsOf(item), artwork });
  }, [catalog, artwork, vodMeta, detailsOf]);

  const heroState = useMemo(() => buildHeroSlides({
    items,
    unfinished,
    newest,
    vodMeta,
    detailsOf,
    artwork,
    catalog,
    titlesPending,
    maxSlides: 5,
  }), [items, unfinished, newest, vodMeta, detailsOf, artwork, catalog, titlesPending]);

  const showSpotlight = !chosen && !searching && view === 'home';
  const continueRow = showSpotlight ? unfinished.slice(1, CONTINUE_LIMIT + 1) : [];

  const allDialogTitles = useMemo(
    () => [...catalog.movies, ...catalog.shows],
    [catalog.movies, catalog.shows],
  );

  const myListTitles = useMemo(() => {
    if (watchlist.ids.length === 0) return [];
    const vodByKey = new Map(vodItems.map((item) => [watchlistKeyForLibrary(item.library_id), item]));
    const resolved = [];
    for (const id of watchlist.ids) {
      const fromCatalog = catalog.bySlug.get(id);
      if (fromCatalog) {
        resolved.push(fromCatalog);
        continue;
      }
      const vodItem = vodByKey.get(id);
      if (vodItem) {
        const meta = vodMeta[vodItem.library_id];
        const details = detailsOf(vodItem);
        const info = presentLibrary({ item: vodItem, meta, details, artwork });
        resolved.push({
          slug: id,
          type: 'library',
          item: vodItem,
          title: info.title,
          year: info.year || null,
          genres: details?.genres || [],
          posterPath: details?.posterPath || '',
          posterUrl: info.portrait || info.wide || '',
          thumbIds: info.thumbIds || [],
          playable: { item: vodItem },
        });
      }
    }
    return resolved;
  }, [watchlist.ids, catalog.bySlug, vodItems, vodMeta, detailsOf, artwork]);

  const searchIndex = useMemo(
    () => (searchReady ? (items || []) : []).map((item) => {
      const details = detailsOf(item);
      return {
        item,
        text: `${libraryText(item, vodMeta[item.library_id])} ${normalizeText([details?.title, details?.subtitle, details?.synopsis, ...(details?.genres || [])].filter(Boolean).join(' '))}`,
        hits: catalogs[item.library_id]?.entries ? [] : libraryHits(item, vodMeta[item.library_id]),
      };
    }),
    [items, vodMeta, catalogs, searchReady, detailsOf],
  );
  // Build episode search index lazily only when the user actually types a query (0ms focus stall)
  const episodes = useMemo(
    () => (words.length > 0 ? episodeIndex([...catalog.shows, ...catalog.folders]) : []),
    [words.length, catalog],
  );
  const found = useMemo(() => {
    if (!searching) return { titles: [], hits: [], libraries: new Set() };
    const matching = searchIndex.filter((entry) => matchesWords(words, entry.text)).map((entry) => entry.item);
    const loose = catalog.loose.map(({ item, entry }) => ({
      key: entry.id, kind: 'file', item, path: null, time: null, href: driveUrl(entry.id), title: entry.title, detail: 'Google Drive', own: entry.text, context: '',
    }));
    return {
      titles: searchTitles([...catalog.shows.filter(({ type }) => type !== 'library'), ...catalog.movies, ...catalog.folders], words),
      hits: searchHits([...searchIndex.flatMap((entry) => entry.hits), ...episodes, ...loose], words),
      libraries: new Set(matching),
    };
  }, [searching, searchIndex, episodes, catalog, words]);

  const arrange = useCallback((list) => sortLibraries(
    searching ? list.filter((item) => found.libraries.has(item)) : list,
    searching ? 'recent' : sort,
    vodMeta,
    history,
  ), [searching, found, sort, vodMeta, history]);
  const resultCount = found.titles.length + found.hits.length + found.libraries.size;
  const stillReading = searching && (titlesPending || probeIds.some((id) => !vodMeta[id]));

  const openLibrary = useCallback((item, { file = null, time = null, autoStart = false, returnKey = null } = {}) => {
    returnKeyRef.current = returnKey || item.library_id;
    setOpenCount((opened) => opened + 1);
    setNotice('');
    setSelectedId(item.library_id);
    setInitialFile(file);
    setInitialTime(time);
    setInitialAutoStart(autoStart);
    setSearchParams(fridgeParams({
      ...place,
      library: item.library_id,
      file,
      t: time !== null && Number.isFinite(time) && time >= 1 ? String(Math.floor(time)) : null,
    }), { replace: false });
  }, [setSearchParams, place]);

  const closeLibrary = useCallback((libraryIdToFocus) => {
    setSelectedId(null);
    setInitialFile(null);
    setInitialTime(null);
    setInitialAutoStart(false);
    setSearchParams(fridgeParams(place), { replace: false });
    if (libraryIdToFocus) {
      const focusBack = () => {
        const target = cardRefs.current.get(returnKeyRef.current)
          || cardRefs.current.get(libraryIdToFocus)
          || mainRef.current?.querySelector('.fridge-hero__play')
          || mainRef.current;
        if (target && target.isConnected) target.focus?.();
      };
      requestAnimationFrame(() => requestAnimationFrame(focusBack));
    }
  }, [setSearchParams, place]);

  const toggleLibrary = useCallback((item) => {
    if (selectedId === item.library_id) closeLibrary(item.library_id);
    else openLibrary(item, { autoStart: false });
  }, [selectedId, closeLibrary, openLibrary]);

  const handleSelectFile = useCallback((filePath) => {
    if (!selectedId) return;
    setSearchParams(fridgeParams({ ...place, library: selectedId, file: filePath }), { replace: true });
  }, [selectedId, setSearchParams, place]);

  const playResume = useCallback((item, resume, returnKey = null) => {
    openLibrary(item, { file: resume.path, time: Math.max(0, resume.t - 3), autoStart: true, returnKey });
  }, [openLibrary]);

  const playPath = useCallback((item, path, returnKey) => {
    const resume = history[item.library_id]?.[path];
    if (resume && !resume.done) playResume(item, { ...resume, path }, returnKey);
    else openLibrary(item, { file: path, autoStart: true, returnKey });
  }, [history, openLibrary, playResume]);

  const showTitle = useCallback((title, { fromSurprise = false } = {}) => {
    if (!fromSurprise) setSurprisePool(null);
    if (title.type === 'library') {
      openLibrary(title.item, { returnKey: title.slug });
      return;
    }
    dialogPushedRef.current = true;
    setSearchParams(fridgeParams({ ...place, title: title.slug }));
  }, [openLibrary, setSearchParams, place]);

  const hideTitle = useCallback(() => {
    setSurprisePool(null);
    if (dialogPushedRef.current) {
      dialogPushedRef.current = false;
      navigate(-1);
    } else {
      setSearchParams(fridgeParams(place), { replace: true });
    }
  }, [navigate, setSearchParams, place]);

  const handleSurprise = useCallback((pool, excludeKey = null) => {
    const candidates = Array.isArray(pool) ? pool : [];
    const picked = pickSurprise(candidates, excludeKey);
    if (!picked) return;
    if (picked.library_id && !picked.slug) {
      setSurprisePool(null);
      openLibrary(picked, { autoStart: false });
      return;
    }
    if (picked.type === 'library') {
      setSurprisePool(null);
      openLibrary(picked.item, { autoStart: false, returnKey: picked.slug });
      return;
    }
    setSurprisePool(candidates);
    showTitle(picked, { fromSurprise: true });
  }, [openLibrary, showTitle]);

  const handleRollSurprise = useCallback(() => {
    const pool = surprisePool && surprisePool.length > 1 ? surprisePool : allDialogTitles;
    const picked = pickSurprise(pool, openTitle?.slug || null);
    if (!picked) return;
    if (picked.type === 'library') {
      setSurprisePool(null);
      openLibrary(picked.item, { autoStart: false, returnKey: picked.slug });
      return;
    }
    setSearchParams(fridgeParams({ ...place, title: picked.slug }), { replace: true });
  }, [surprisePool, allDialogTitles, openTitle, openLibrary, setSearchParams, place]);

  const handleToggleWatchlistKey = useCallback((key) => {
    if (!key) return;
    watchlist.toggle(key);
  }, [watchlist]);

  const handleToggleWatchlistTitle = useCallback((title) => {
    const key = watchlistKeyForTitle(title);
    if (key) watchlist.toggle(key);
  }, [watchlist]);

  const handleToggleWatchlistLibrary = useCallback((item) => {
    const key = watchlistKeyForLibrary(item.library_id);
    if (key) watchlist.toggle(key);
  }, [watchlist]);

  const handleDismissResume = useCallback((libraryId, path) => {
    clearResume(libraryId, path);
    refreshHistory();
  }, [refreshHistory]);

  const handleToggleWatched = useCallback((libraryId, path, duration = 1) => {
    toggleWatched(libraryId, path, duration);
    refreshHistory();
  }, [refreshHistory]);

  const handleResetProgress = useCallback((libraryId, path) => {
    clearResume(libraryId, path);
    refreshHistory();
  }, [refreshHistory]);

  const handlePlayHeroSlide = useCallback((slide) => {
    if (!slide) return;
    if ((slide.kind || slide.type) === 'title') {
      const { title } = slide;
      if (title.playable) {
        playPath(title.playable.item, title.playable.entry.member.path, title.slug);
      } else {
        showTitle(title);
      }
      return;
    }
    if (slide.resume) playResume(slide.item, slide.resume);
    else openLibrary(slide.item, { file: slide.path, autoStart: true });
  }, [playPath, showTitle, playResume, openLibrary]);

  const handleDetailsHeroSlide = useCallback((slide) => {
    if (!slide) return;
    if ((slide.kind || slide.type) === 'title') {
      showTitle(slide.title);
      return;
    }
    openLibrary(slide.item, { file: slide.path });
  }, [showTitle, openLibrary]);

  const seeAll = (target) => {
    setSearchParams(fridgeParams({ view: target.titles[0].type === 'movie' ? 'movies' : 'shows', rail: target.id }));
    pageRef.current?.scrollIntoView?.({ block: 'start' });
  };

  const showStorage = view === 'home' || view === 'files' || watching;
  const jumpToStorage = (event) => {
    if (showStorage && !searching) return;
    event.preventDefault();
    setQuery('');
    setSearchParams(fridgeParams({ view: 'files' }));
    requestAnimationFrame(() => document.getElementById('fridge-storage')?.scrollIntoView?.({ block: 'start' }));
  };

  const retryCatalogs = () => {
    setCatalogs((current) => Object.fromEntries(Object.entries(current).filter(([, value]) => value.entries)));
    setCatalogAttempt((attempt) => attempt + 1);
  };

  const openSite = useCallback(async (item) => {
    setNotice('');
    try {
      if (!(await openEntry(ticket, item))) setNotice(NO_CONTENT_ORIGIN);
    } catch (err) {
      setNotice(problem(err));
    }
  }, [ticket]);

  const signIn = async () => {
    setSignInError('');
    try {
      await signInToCommons(`/fridge${location.search || ''}`);
    } catch (err) {
      setSignInError(err?.message || 'Could not start sign-in.');
    }
  };

  const keepRef = useCallback((key) => {
    let cb = refCallbacksRef.current.get(key);
    if (!cb) {
      cb = (el) => {
        if (el) cardRefs.current.set(key, el);
        else cardRefs.current.delete(key);
      };
      refCallbacksRef.current.set(key, cb);
    }
    return cb;
  }, []);

  const cacheItems = cache?.items || [];

  const vodShelf = (list) => (
    <VodShelf
      items={list}
      metas={vodMeta}
      detailsOf={detailsOf}
      artwork={artwork}
      selectedId={selectedId}
      ticket={ticket}
      cacheItems={cacheItems}
      livePreviewEnabled={livePreview.enabled}
      watchlistSet={watchlist.set}
      onToggleWatchlist={handleToggleWatchlistLibrary}
      onToggle={toggleLibrary}
      onShare={setSharingItem}
      onMeta={rememberMeta}
      cardRefs={cardRefs}
    />
  );

  const posterCards = (titles, prefix, highlightWords = null) => titles.map((title) => (
    <PosterCard
      key={title.slug}
      title={title}
      artwork={artwork}
      posterUrl={title.posterUrl}
      onOpen={(picked) => {
        if (searching && query.trim().length >= 2) recentSearches.add(query.trim());
        showTitle(picked);
      }}
      buttonRef={keepRef(`${prefix}${title.slug}`)}
      inWatchlist={watchlist.set.has(watchlistKeyForTitle(title))}
      onToggleWatchlist={handleToggleWatchlistTitle}
      highlightWords={highlightWords}
    />
  ));

  const compactRows = (title, list) => (
    <CompactRows
      title={title}
      items={list}
      selectedId={selectedId}
      sharingId={sharingItem?.library_id}
      onToggle={toggleLibrary}
      onShare={setSharingItem}
      buttonRefs={cardRefs}
    />
  );

  const sortLibrariesSelect = (
    <Suspense fallback={null}>
      <SortSelect value={sort} onChange={setSort} options={SORTS} ariaLabel="Sort library" />
    </Suspense>
  );

  const titlesNotice = (
    <>
      {catalogsFailed && (
        <p role="alert" className="cc-notice cc-notice--error">
          Couldn&apos;t load your movies and shows.
          <Button type="button" variant="ghost" className="fridge-pill" onClick={retryCatalogs}>Retry</Button>
        </p>
      )}
      {titlesPending && !catalogsFailed && (
        <>
          <p role="status" className="cc-fridge-visually-hidden">Loading movies and shows…</p>
          <div className="fridge-lane fridge-lane--pending" aria-hidden="true">
            {Array.from({ length: 8 }, (_, index) => <Skeleton key={index} />)}
          </div>
        </>
      )}
    </>
  );

  const homeSurprisePool = useMemo(
    () => [...catalog.movies, ...catalog.shows],
    [catalog.movies, catalog.shows],
  );

  const home = (
    <>
      {continueRow.length > 0 && (
        <PosterRail title="Continue Watching" variant="wide">
          {continueRow.map((resume) => {
            const item = items.find((entry) => entry.library_id === resume.libraryId);
            if (!item) return null;
            const key = `continue/${item.library_id}/${resume.path}`;
            const member = vodMeta[item.library_id]?.members?.find((m) => m.path === resume.path);
            return (
              <MediaTile
                key={key}
                libraryId={item.library_id}
                path={resume.path}
                view={describe(item, resume.path)}
                artwork={artwork}
                resume={resume}
                isHot={member?.state === 'hot'}
                livePreviewEnabled={livePreview.enabled}
                ticket={ticket}
                onPlay={() => playResume(item, resume, key)}
                onDismiss={() => handleDismissResume(item.library_id, resume.path)}
                buttonRef={keepRef(key)}
              />
            );
          })}
        </PosterRail>
      )}
      {myListTitles.length > 0 && (
        <PosterRail title="My List" count={myListTitles.length}>
          {posterCards(myListTitles, 'mylist/')}
        </PosterRail>
      )}
      {recentVods.length + catalog.playables.length > 0 && (
        <PosterRail
          title="Stream Instantly in Fridge"
          variant="wide"
        >
          {recentVods.map((item) => (
            <VodCard
              key={item.library_id}
              item={item}
              knownMeta={vodMeta[item.library_id]}
              details={detailsOf(item)}
              artwork={artwork}
              isSelected={selectedId === item.library_id}
              ticket={ticket}
              cacheItems={cacheItems}
              livePreviewEnabled={livePreview.enabled}
              inWatchlist={watchlist.set.has(watchlistKeyForLibrary(item.library_id))}
              onToggleWatchlist={handleToggleWatchlistLibrary}
              onToggle={() => toggleLibrary(item)}
              onShare={() => setSharingItem(item)}
              onMeta={rememberMeta}
              buttonRef={keepRef(item.library_id)}
            />
          ))}
          {!titlesPending && catalog.playables.map((playable) => {
            const { item, entry, path } = playable;
            const key = `${item.library_id}/${path}`;
            return (
              <MediaTile
                key={key}
                libraryId={item.library_id}
                path={path}
                view={presentPlayable(playable, artwork)}
                artwork={artwork}
                badge={stateBadge(item, [entry.member])}
                resume={history[item.library_id]?.[path]}
                isHot={entry.member?.state === 'hot'}
                livePreviewEnabled={livePreview.enabled}
                ticket={ticket}
                onPlay={() => playPath(item, path, key)}
                buttonRef={keepRef(key)}
              />
            );
          })}
        </PosterRail>
      )}
      {!titlesPending && homeSurprisePool.length > 1 && (
        <div className="fridge-surprise-bar">
          <Button
            type="button"
            variant="ghost"
            className="fridge-pill"
            onClick={() => handleSurprise(homeSurprisePool)}
          >
            <Shuffle aria-hidden="true" />
            Surprise me
          </Button>
        </div>
      )}
      {titlesNotice}
      {!titlesPending && catalog.rails.map((entry) => (
        <PosterRail key={entry.id} title={entry.title} count={entry.titles.length} onSeeAll={() => seeAll(entry)}>
          {posterCards(entry.titles.slice(0, RAIL_LIMIT), `${entry.id}/`)}
        </PosterRail>
      ))}
      {compactRows('From your apps', appItems)}
      {compactRows('Sites and games', otherItems)}
    </>
  );

  const browse = (
    <>
      {titlesNotice}
      {!titlesPending && (
        <Suspense fallback={<div className="fridge-lane fridge-lane--pending" aria-hidden="true">{Array.from({ length: 8 }, (_, index) => <Skeleton key={index} />)}</div>}>
          <BrowseTitles
            key={`${view}:${rail ? rail.id : ''}`}
            heading={VIEWS[view]}
            titles={view === 'movies' ? catalog.movies : catalog.shows}
            rail={rail}
            onClearRail={() => setSearchParams(fridgeParams({ view }))}
            artwork={artwork}
            onOpen={showTitle}
            keepRef={keepRef}
            watchlistSet={watchlist.set}
            onToggleWatchlist={handleToggleWatchlistTitle}
            onSurprise={(pool) => handleSurprise(pool)}
          />
        </Suspense>
      )}
    </>
  );

  const live = (
    <div className="fridge-browse">
      <div className="fridge-browse__head">
        <h3>Live Sets</h3>
        <span className="fridge-lane__count">{liveItems.length}</span>
        {liveItems.length > 1 && (
          <Button
            type="button"
            variant="ghost"
            className="fridge-pill"
            onClick={() => handleSurprise(arrange(liveItems))}
          >
            <Shuffle aria-hidden="true" />
            Surprise me
          </Button>
        )}
        {sortLibrariesSelect}
      </div>
      {vodShelf(arrange(liveItems))}
    </div>
  );

  const files = (
    <>
      <div className="fridge-browse__head">
        <h3>All Files</h3>
        {sortLibrariesSelect}
      </div>
      {views.includes('sharing') && (
        <p className="cc-account-muted">
          Want to give someone access? <Link to="/fridge?view=sharing">Use the shorter Sharing list</Link>
        </p>
      )}
      {vodItems.length > 0 && (
        <div className="fridge-group">
          <h3>Published videos</h3>
          {vodShelf(arrange(vodItems))}
        </div>
      )}
      {catalog.folders.length > 0 && (
        <div className="fridge-group">
          <h3>Other Drive folders</h3>
          <ul className="fridge-wall">{posterCards(catalog.folders, '')}</ul>
        </div>
      )}
      <SearchHits
        title="Other Drive files"
        hits={catalog.loose.map(({ item, entry }) => ({ key: entry.id, kind: 'file', item, href: driveUrl(entry.id), title: entry.title, detail: 'Google Drive' }))}
        onOpen={() => {}}
      />
      {compactRows('From your apps', arrange(appItems))}
      {compactRows('Sites and games', arrange(otherItems))}
    </>
  );

  const matchedVods = searching ? arrange(vodItems) : [];
  const matchedApps = searching ? arrange(appItems) : [];
  const matchedOther = searching ? arrange(otherItems) : [];
  const matchedShows = searching ? found.titles.filter((t) => t.type !== 'movie') : [];
  const matchedMovies = searching ? found.titles.filter((t) => t.type === 'movie') : [];
  const matchedPlayableTitles = searching ? found.titles.filter((t) => Boolean(t.playable)) : [];

  const searchCategories = [
    matchedVods.length + matchedPlayableTitles.length > 0 && { id: 'playable', label: 'Play in Fridge' },
    matchedShows.length > 0 && { id: 'shows', label: 'Shows' },
    matchedMovies.length > 0 && { id: 'movies', label: 'Movies' },
    found.hits.length > 0 && { id: 'hits', label: 'Chapters & Episodes' },
  ].filter(Boolean);

  const activeSearchFilter = searchCategories.some((cat) => cat.id === searchFilter) ? searchFilter : 'all';
  const visibleVods = activeSearchFilter === 'all' || activeSearchFilter === 'playable' ? matchedVods : [];
  const visibleTitles = activeSearchFilter === 'all'
    ? found.titles
    : activeSearchFilter === 'playable'
      ? matchedPlayableTitles
      : activeSearchFilter === 'shows'
        ? matchedShows
        : activeSearchFilter === 'movies'
          ? matchedMovies
          : [];
  const visibleHits = activeSearchFilter === 'all' || activeSearchFilter === 'hits' ? found.hits : [];

  const handleSearchSubmit = () => {
    const trimmed = query.trim();
    if (trimmed.length >= 2) recentSearches.add(trimmed);
    if (watching && trimmed) {
      closeLibrary();
      return;
    }
    if (!searching || resultCount === 0) return;
    if (visibleTitles.length > 0 && (visibleVods.length === 0 || visibleTitles[0].type !== 'library')) {
      showTitle(visibleTitles[0]);
    } else if (visibleVods.length > 0) {
      openLibrary(visibleVods[0], { autoStart: false });
    } else if (visibleHits.length > 0 && !visibleHits[0].href) {
      const hit = visibleHits[0];
      if (hit.kind === 'episode') playPath(hit.item, hit.path);
      else openLibrary(hit.item, { file: hit.path, time: hit.time, autoStart: hit.kind !== 'file' });
    }
  };

  const results = (
    <>
      <p role="status" className="fridge-results">
        {resultCount > 0
          ? `${resultCount.toLocaleString()} ${resultCount === 1 ? 'result' : 'results'} for “${deferredQuery.trim()}”`
          : stillReading ? 'Searching your library…' : `Nothing matches “${deferredQuery.trim()}”`}
      </p>
      {resultCount > 0 && searchCategories.length >= 2 && (
        <div className="fridge-chips fridge-search-filters" role="group" aria-label="Filter search results">
          {[{ id: 'all', label: 'All' }, ...searchCategories].map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className="fridge-chip"
              aria-pressed={activeSearchFilter === id}
              onClick={() => setSearchFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {visibleVods.length > 0 && (
        <div className="fridge-group">
          <h3>Stream in Fridge</h3>
          {vodShelf(visibleVods)}
        </div>
      )}
      {visibleTitles.length > 0 && (
        <div className="fridge-group">
          <h3>Movies and shows</h3>
          <ul className="fridge-wall">{posterCards(visibleTitles, 'found/', words)}</ul>
        </div>
      )}
      <SearchHits
        key={words.join(' ')}
        hits={visibleHits}
        highlightWords={words}
        onOpen={(hit) => {
          if (query.trim().length >= 2) recentSearches.add(query.trim());
          if (hit.kind === 'episode') playPath(hit.item, hit.path);
          else openLibrary(hit.item, { file: hit.path, time: hit.time, autoStart: hit.kind !== 'file' });
        }}
      />
      {activeSearchFilter === 'all' && compactRows('From your apps', matchedApps)}
      {activeSearchFilter === 'all' && compactRows('Sites and games', matchedOther)}
    </>
  );

  const sharing = view === 'sharing' && items && (
    <Suspense fallback={<p role="status" className="cc-account-muted">Loading who you share with…</p>}>
      <FridgeSharing items={items} />
    </Suspense>
  );

  const content = searching ? results : { home, movies: browse, shows: browse, live, files, sharing }[view];
  const ThemeIcon = theme === 'dark' ? Moon : theme === 'light' ? Sun : Monitor;

  return (
    <div className="fridge-page fridge-vod-surface" ref={pageRef}>
      <div className="fridge-topbar">
        <SiteHeader product="Fridge" to="/fridge" onProductClick={() => setQuery('')}>
          {status === 'signed-in' && (
            <>
              <nav className="fridge-nav" aria-label="Fridge">
                {views.map((key) => (
                  <Link
                    key={key}
                    to={key === 'home' ? '/fridge' : `/fridge?view=${key}`}
                    aria-current={!searching && !watching && view === key ? 'page' : undefined}
                    onClick={() => {
                      setQuery('');
                      pageRef.current?.scrollIntoView?.({ block: 'start' });
                    }}
                  >
                    {VIEWS[key]}
                  </Link>
                ))}
              </nav>
              <SearchBox
                value={query}
                onChange={(value) => {
                  setSearchReady(true);
                  setQuery(value);
                }}
                onFocus={() => setSearchReady(true)}
                onSubmit={handleSearchSubmit}
                recent={recentSearches.recent}
                onPickRecent={(term) => {
                  setSearchReady(true);
                  setQuery(term);
                  recentSearches.add(term);
                  if (watching) closeLibrary();
                }}
                onRemoveRecent={recentSearches.remove}
                onClearRecent={recentSearches.clear}
              />
              {cache && (
                <a
                  href="#fridge-storage"
                  className="fridge-meter"
                  aria-label={`Hot cache: ${formatBytes(cache.used_bytes)} of ${formatBytes(cache.cap_bytes)}`}
                  onClick={jumpToStorage}
                >
                  <span className="fridge-meter__track" aria-hidden="true">
                    <span style={{ width: `${cache.cap_bytes > 0 ? Math.min(100, (cache.used_bytes / cache.cap_bytes) * 100) : 0}%` }} />
                  </span>
                  {cacheMeter(cache)}
                </a>
              )}
              <Button
                type="button"
                variant="ghost"
                className="fridge-pill fridge-pill--ghost fridge-pill--icon fridge-preview-toggle"
                aria-pressed={livePreview.enabled}
                aria-label={livePreview.enabled ? 'Live previews: On (turn off)' : 'Live previews: Off (turn on)'}
                title={livePreview.enabled ? 'Live previews: On' : 'Live previews: Off'}
                onClick={livePreview.toggle}
              >
                {livePreview.enabled ? <Video aria-hidden="true" /> : <VideoOff aria-hidden="true" />}
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="fridge-pill fridge-pill--ghost fridge-pill--icon fridge-theme-toggle"
                aria-label={THEME_NEXT_LABEL[theme]}
                title={THEME_TITLE[theme]}
                onClick={cycleTheme}
              >
                <ThemeIcon aria-hidden="true" />
              </Button>
            </>
          )}
        </SiteHeader>
      </div>
      <main id="fridge-main" ref={mainRef} tabIndex={-1} className="fridge-shell">
        {status === 'signed-in' && <h1 className="cc-fridge-visually-hidden">Your fridge</h1>}
        {status === 'signed-in' && probeIds.map((id) => (
          <LibraryProbe
            key={id}
            libraryId={id}
            ticket={ticket}
            onMeta={rememberMeta}
            priority={priorityProbeSet.has(id)}
          />
        ))}
        {status === 'signed-in' && catalogItems.map((item) => (
          <CatalogLoader
            key={`${item.library_id}:${catalogAttempt}`}
            libraryId={item.library_id}
            members={vodMeta[item.library_id].members}
            onCatalog={rememberCatalog}
          />
        ))}

        {status === 'loading' ? (
          <p role="status" className="cc-account-muted">Loading…</p>
        ) : status === 'signed-out' ? (
          <section className="fridge-library">
            <div className="fridge-head"><h1>Your fridge</h1></div>
            <p>Sign in to open what you published from your freezer.</p>
            <p className="fridge-signin">
              <button type="button" className="cc-button cc-button--primary" onClick={signIn}>
                Continue with Google
              </button>
            </p>
            {signInError && <p className="cc-notice cc-notice--error" role="alert">{signInError}</p>}
          </section>
        ) : (
          <>
            {unknownDeepLink && (
              <p role="status" className="cc-notice">
                This item isn&apos;t in your library. Ask the owner to share it.
              </p>
            )}

            {watching && (
              <Suspense fallback={<div className="fridge-stage fridge-stage--pending" aria-hidden="true" />}>
                <VodTheater
                  key={`${chosen.library_id}:${openCount}`}
                  item={chosen}
                  catalog={catalogs[chosen.library_id]?.entries || null}
                  details={detailsOf(chosen)}
                  initialMeta={vodMeta[chosen.library_id] || null}
                  describe={(path, manifest) => describe(chosen, path, manifest)}
                  ticket={ticket}
                  cacheItems={cacheItems}
                  onReloadCache={loadCache}
                  initialFile={initialFile}
                  initialTime={initialTime}
                  initialAutoStart={initialAutoStart}
                  inWatchlist={watchlist.set.has(watchlistKeyForLibrary(chosen.library_id))}
                  onToggleWatchlist={() => handleToggleWatchlistLibrary(chosen)}
                  history={history}
                  onHistoryChange={refreshHistory}
                  onSelectFile={handleSelectFile}
                  onShare={() => setSharingItem(chosen)}
                  onClose={() => closeLibrary(chosen.library_id)}
                />
              </Suspense>
            )}

            <section
              className={`fridge-library${watching ? ' fridge-library--below' : ''}`}
              aria-labelledby="fridge-library-heading"
            >
              <h2 id="fridge-library-heading" className="cc-fridge-visually-hidden">Library</h2>

              {showSpotlight && heroState.pending && <Skeleton className="fridge-hero fridge-hero--pending" />}
              {showSpotlight && !heroState.pending && heroState.slides.length > 0 && (
                <HeroSpotlight
                  slides={heroState.slides}
                  vodMeta={vodMeta}
                  describe={describe}
                  artwork={artwork}
                  cacheItems={cacheItems}
                  watchlistSet={watchlist.set}
                  livePreviewEnabled={livePreview.enabled}
                  ticket={ticket}
                  previewPaused={Boolean(openTitle || sharingItem || watching)}
                  onPlaySlide={handlePlayHeroSlide}
                  onDetailsSlide={handleDetailsHeroSlide}
                  onToggleWatchlist={handleToggleWatchlistKey}
                  onDismissResume={handleDismissResume}
                />
              )}

              {notice && <p role="status" className="cc-notice">{notice}</p>}
              {libraryError && (
                <p role="alert" className="cc-notice cc-notice--error">
                  {libraryError}{' '}
                  <button type="button" className="cc-button cc-button--ghost" onClick={loadLibrary}>
                    Retry
                  </button>
                </p>
              )}
              {items === null ? !libraryError && <p role="status" className="cc-account-muted">Loading your library…</p>
                : items.length === 0 ? (
                  <p className="cc-account-muted">
                    Nothing published yet. Run <code>fridge publish</code> on a machine to add something.
                  </p>
                ) : content}
              {chosen && chosen.kind !== 'media' && (
                <SiteMembers key={chosen.library_id} item={chosen} onOpenEntry={openSite} />
              )}
            </section>

            {openTitle && !watching && openTitle.type !== 'library' && (
              <Suspense fallback={null}>
                <TitleDialog
                  key={openTitle.slug}
                  title={openTitle}
                  artwork={artwork}
                  allTitles={allDialogTitles}
                  history={history}
                  inWatchlist={watchlist.set.has(watchlistKeyForTitle(openTitle))}
                  onToggleWatchlist={handleToggleWatchlistTitle}
                  onToggleWatched={handleToggleWatched}
                  onResetProgress={handleResetProgress}
                  onSelectTitle={showTitle}
                  isSurprise={Boolean(surprisePool)}
                  onRollSurprise={handleRollSurprise}
                  livePreviewEnabled={livePreview.enabled}
                  ticket={ticket}
                  onPlay={(item, entry) => playPath(item, entry.member.path)}
                  onClose={hideTitle}
                />
              </Suspense>
            )}

            {sharingItem && (
              <Suspense fallback={null}>
                <FridgeShares
                  item={sharingItem}
                  title={displayTitle(sharingItem, vodMeta[sharingItem.library_id]?.manifest || detailsOf(sharingItem))}
                  open
                  onOpenChange={(nextOpen) => { if (!nextOpen) setSharingItem(null); }}
                />
              </Suspense>
            )}

            {showStorage && !searching && (
              <div id="fridge-storage" className="fridge-storage">
                <FridgeCache
                  cache={cache}
                  error={cacheError}
                  reload={loadCache}
                  setCache={setCache}
                  labels={labels}
                  artworkId={artworkId}
                />
                <Suspense fallback={null}>
                  <FridgeMetrics />
                </Suspense>
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
