import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { ArrowUpDown } from 'lucide-react';
import SiteHeader from '../components/SiteHeader.jsx';
import { commonsRequest, signInToCommons, useCommonsIdentity } from '../components/commonsIdentity.js';
import FridgeCache from './FridgeCache.jsx';
import FridgeMetrics from './FridgeMetrics.jsx';
import FridgeShares from './FridgeShares.jsx';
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
import BrowseTitles from './vod/BrowseTitles.jsx';
import HeroSpotlight from './vod/HeroSpotlight.jsx';
import { CatalogLoader, LibraryProbe } from './vod/LibraryProbe.jsx';
import MediaTile from './vod/MediaTile.jsx';
import PosterCard from './vod/PosterCard.jsx';
import PosterRail from './vod/PosterRail.jsx';
import SearchBox from './vod/SearchBox.jsx';
import SearchHits from './vod/SearchHits.jsx';
import TitleDialog from './vod/TitleDialog.jsx';
import VodCard from './vod/VodCard.jsx';
import VodShelf from './vod/VodShelf.jsx';
import VodTheater from './vod/VodTheater.jsx';
import { ARTWORK_LABEL, buildCatalog, episodeIndex, isArtworkPack, searchTitles } from './vod/catalog.js';
import { isLiveSet, presentLibrary, presentPlayable } from './vod/present.js';
import { driveUrl, hasScreening } from './vod/screening.js';
import { useArtwork } from './vod/useArtwork.js';
import { resolveVideoOrder } from './vod/vodManifest.js';
import { findPoster } from './vod/vodPosters.js';
import { listUnfinished, readResumeStore } from './vod/vodResume.js';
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
import '@cozy/design-system/cozy-wabi/components.css';
import '../account/account.css';
import './fridge.css';

const KINDS = { media: 'Media', site: 'Site', game: 'Game' };
const VIEWS = { home: 'Home', shows: 'Shows', movies: 'Movies', live: 'Live Sets', files: 'All Files' };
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
  const { status } = useCommonsIdentity();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const ticket = useTickets();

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
  const [sort, setSort] = useState('recent');
  const [history, setHistory] = useState(readResumeStore);
  const [openCount, setOpenCount] = useState(0);

  const cardRefs = useRef(new Map());
  const returnKeyRef = useRef(null);
  const dialogPushedRef = useRef(false);
  const pageRef = useRef(null);

  useEffect(() => {
    document.body.classList.add('cc-account-body', 'fridge-body');
    const previous = document.title;
    document.title = 'Fridge · Cozy Commons';
    return () => {
      document.body.classList.remove('cc-account-body', 'fridge-body');
      document.title = previous;
    };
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

  useEffect(() => { setHistory(readResumeStore()); }, [selectedId]);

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
    displayTitle(entry, detailsOf(entry)),
  ])), [items, detailsOf]);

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

  const deferredQuery = useDeferredValue(query);
  const words = useMemo(() => (watching ? [] : searchWords(deferredQuery)), [watching, deferredQuery]);
  const searching = words.length > 0;

  const unfinished = useMemo(() => {
    const mediaIds = (items || []).filter((entry) => entry.kind === 'media').map((entry) => entry.library_id);
    return listUnfinished(history, mediaIds);
  }, [items, history]);

  const recentVods = useMemo(() => sortLibraries(vodItems, 'recent', {}, {}), [vodItems]);
  const newest = useMemo(() => recentVods.slice(0, HERO_CANDIDATES), [recentVods]);

  const probeIds = useMemo(() => {
    if (!items) return [];
    const media = items.filter((entry) => entry.kind === 'media');
    if (searchReady) return [...packIds, ...media.map((entry) => entry.library_id)];
    const isLessonPack = (entry) => libraryTitle(entry.label) !== entry.label;
    return [...new Set([
      ...packIds,
      ...(artworkId ? [artworkId] : []),
      ...(published || []).filter((entry) => entry.kind === 'media' && isAppOwnedLibrary(entry) && !isLessonPack(entry)).map((entry) => entry.library_id),
      ...newest.map((entry) => entry.library_id),
      ...unfinished.slice(0, CONTINUE_LIMIT + 1).map((entry) => entry.libraryId),
      ...vodItems.filter(detailsOf).map((entry) => entry.library_id),
    ])];
  }, [items, published, packIds, artworkId, newest, unfinished, searchReady, vodItems, detailsOf]);

  const screenings = useMemo(
    () => catalogItems
      .filter((item) => catalogs[item.library_id]?.entries)
      .map((item) => ({ item, entries: catalogs[item.library_id].entries })),
    [catalogItems, catalogs],
  );
  const catalogsLoading = catalogItems.some((item) => !catalogs[item.library_id])
    || (catalogItems.length === 0 && appItems.some((item) => probeIds.includes(item.library_id) && !vodMeta[item.library_id]));
  const catalogsFailed = catalogItems.some((item) => catalogs[item.library_id]?.entries === null);

  const catalog = useMemo(() => buildCatalog({
    screenings,
    artwork: artwork.catalog,
    libraries: vodItems.flatMap((item) => {
      const details = detailsOf(item);
      return details?.rail ? [{ item, details, episodeCount: videosOf(vodMeta[item.library_id]?.members).length }] : [];
    }),
  }), [screenings, artwork.catalog, vodItems, detailsOf, vodMeta]);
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
  ].filter(Boolean);
  const wantedView = searchParams.get('view');
  const view = Object.hasOwn(VIEWS, wantedView || '') && (views.includes(wantedView) || titlesPending || !items) ? wantedView : 'home';
  const railId = searchParams.get('rail');
  const rail = (view === 'movies' || view === 'shows') && catalog.rails.find(({ id }) => id === railId);
  const place = useMemo(() => ({ view: view === 'home' ? null : view, rail: rail ? rail.id : null }), [view, rail]);
  const openTitle = titlesPending ? null : catalog.bySlug.get(searchParams.get('title')) || null;

  const describe = useCallback((item, path, manifest = null) => {
    const playable = catalog.playables.find((entry) => entry.item.library_id === item.library_id && entry.path === path);
    if (playable) return presentPlayable(playable, artwork);
    const meta = vodMeta[item.library_id];
    return presentLibrary({ item, path, meta: manifest ? { ...meta, manifest } : meta, details: detailsOf(item), artwork });
  }, [catalog, artwork, vodMeta, detailsOf]);

  const hero = useMemo(() => {
    if (!items) return null;
    if (unfinished.length > 0) {
      const [resume] = unfinished;
      const item = items.find((entry) => entry.library_id === resume.libraryId);
      return vodMeta[resume.libraryId] ? { item, resume, path: resume.path } : { pending: true };
    }
    let portrait = null;
    for (const item of newest) {
      const meta = vodMeta[item.library_id];
      if (!meta) return { pending: true };
      const videos = resolveVideoOrder(videosOf(meta.members), meta.manifest);
      if (videos.length === 0) continue;
      const found = { item, resume: null, path: (videos.find((video) => video.path === item.entry) || videos[0]).path };
      const details = detailsOf(item);
      if (meta.posterPath || findPoster(item.library_id) || (details?.posterPath && details.wide)) return found;
      if (artworkLoading) return { pending: true };
      if (details?.posterPath && !portrait) portrait = found;
    }
    return portrait;
  }, [items, unfinished, newest, vodMeta, detailsOf, artworkLoading]);

  const showSpotlight = !chosen && !searching && view === 'home';
  const continueRow = showSpotlight ? unfinished.slice(1, CONTINUE_LIMIT + 1) : [];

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
  const episodes = useMemo(() => (searchReady ? episodeIndex([...catalog.shows, ...catalog.folders]) : []), [searchReady, catalog]);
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
      requestAnimationFrame(() => {
        const target = cardRefs.current.get(returnKeyRef.current) || cardRefs.current.get(libraryIdToFocus);
        target?.focus?.();
      });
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

  const showTitle = useCallback((title) => {
    if (title.type === 'library') {
      openLibrary(title.item, { returnKey: title.slug });
      return;
    }
    dialogPushedRef.current = true;
    setSearchParams(fridgeParams({ ...place, title: title.slug }));
  }, [openLibrary, setSearchParams, place]);

  const hideTitle = useCallback(() => {
    if (dialogPushedRef.current) {
      dialogPushedRef.current = false;
      navigate(-1);
    } else {
      setSearchParams(fridgeParams(place), { replace: true });
    }
  }, [navigate, setSearchParams, place]);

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

  const keepRef = (key) => (el) => {
    if (el) cardRefs.current.set(key, el);
    else cardRefs.current.delete(key);
  };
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
      onToggle={toggleLibrary}
      onShare={setSharingItem}
      onMeta={rememberMeta}
      cardRefs={cardRefs}
    />
  );
  const posterCards = (titles, prefix) => titles.map((title) => (
    <PosterCard
      key={title.slug}
      title={title}
      artwork={artwork}
      onOpen={showTitle}
      buttonRef={keepRef(`${prefix}${title.slug}`)}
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
    <Select value={sort} onValueChange={(value) => setSort(value)}>
      <SelectTrigger className="fridge-pill fridge-sort" aria-label="Sort library">
        <ArrowUpDown aria-hidden="true" />
        <SelectValue>{SORTS[sort]}</SelectValue>
      </SelectTrigger>
      <SelectContent className="fridge-vod-surface fridge-select-content">
        {Object.entries(SORTS).map(([key, label]) => <SelectItem key={key} value={key}>{label}</SelectItem>)}
      </SelectContent>
    </Select>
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

  const home = (
    <>
      {continueRow.length > 0 && (
        <PosterRail title="Continue Watching" variant="wide">
          {continueRow.map((resume) => {
            const item = items.find((entry) => entry.library_id === resume.libraryId);
            const key = `continue/${item.library_id}`;
            return (
              <MediaTile
                key={key}
                libraryId={item.library_id}
                path={resume.path}
                view={describe(item, resume.path)}
                artwork={artwork}
                resume={resume}
                onPlay={() => playResume(item, resume, key)}
                buttonRef={keepRef(key)}
              />
            );
          })}
        </PosterRail>
      )}
      {recentVods.length + catalog.playables.length > 0 && (
        <PosterRail title="Stream Instantly in Fridge" variant="wide">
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
                onPlay={() => playPath(item, path, key)}
                buttonRef={keepRef(key)}
              />
            );
          })}
        </PosterRail>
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
        <BrowseTitles
          key={`${view}:${rail ? rail.id : ''}`}
          heading={VIEWS[view]}
          titles={view === 'movies' ? catalog.movies : catalog.shows}
          rail={rail}
          onClearRail={() => setSearchParams(fridgeParams({ view }))}
          artwork={artwork}
          onOpen={showTitle}
          keepRef={keepRef}
        />
      )}
    </>
  );

  const live = (
    <div className="fridge-browse">
      <div className="fridge-browse__head">
        <h3>Live Sets</h3>
        <span className="fridge-lane__count">{liveItems.length}</span>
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

  const results = (
    <>
      <p role="status" className="fridge-results">
        {resultCount > 0
          ? `${resultCount.toLocaleString()} ${resultCount === 1 ? 'result' : 'results'} for “${deferredQuery.trim()}”`
          : stillReading ? 'Searching your library…' : `Nothing matches “${deferredQuery.trim()}”`}
      </p>
      {arrange(vodItems).length > 0 && (
        <div className="fridge-group">
          <h3>Stream in Fridge</h3>
          {vodShelf(arrange(vodItems))}
        </div>
      )}
      {found.titles.length > 0 && (
        <div className="fridge-group">
          <h3>Movies and shows</h3>
          <ul className="fridge-wall">{posterCards(found.titles, 'found/')}</ul>
        </div>
      )}
      <SearchHits
        key={words.join(' ')}
        hits={found.hits}
        onOpen={(hit) => (hit.kind === 'episode'
          ? playPath(hit.item, hit.path)
          : openLibrary(hit.item, { file: hit.path, time: hit.time, autoStart: hit.kind !== 'file' }))}
      />
      {compactRows('From your apps', arrange(appItems))}
      {compactRows('Sites and games', arrange(otherItems))}
    </>
  );

  const content = searching ? results : { home, movies: browse, shows: browse, live, files }[view];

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
                onSubmit={() => {
                  if (watching && query.trim()) closeLibrary();
                }}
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
            </>
          )}
        </SiteHeader>
      </div>
      <main id="fridge-main" className="fridge-shell">
        {status === 'signed-in' && <h1 className="cc-fridge-visually-hidden">Your fridge</h1>}
        {status === 'signed-in' && probeIds.map((id) => (
          <LibraryProbe key={id} libraryId={id} ticket={ticket} onMeta={rememberMeta} />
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
              <VodTheater
                key={`${chosen.library_id}:${openCount}`}
                item={chosen}
                catalog={catalogs[chosen.library_id]?.entries || null}
                details={detailsOf(chosen)}
                describe={(path, manifest) => describe(chosen, path, manifest)}
                ticket={ticket}
                cacheItems={cacheItems}
                onReloadCache={loadCache}
                initialFile={initialFile}
                initialTime={initialTime}
                initialAutoStart={initialAutoStart}
                onSelectFile={handleSelectFile}
                onShare={() => setSharingItem(chosen)}
                onClose={() => closeLibrary(chosen.library_id)}
              />
            )}

            <section
              className={`fridge-library${watching ? ' fridge-library--below' : ''}`}
              aria-labelledby="fridge-library-heading"
            >
              <h2 id="fridge-library-heading" className="cc-fridge-visually-hidden">Library</h2>

              {showSpotlight && hero?.pending && <Skeleton className="fridge-hero fridge-hero--pending" />}
              {showSpotlight && hero?.item && (
                <HeroSpotlight
                  item={hero.item}
                  path={hero.path}
                  resume={hero.resume}
                  meta={vodMeta[hero.item.library_id]}
                  view={describe(hero.item, hero.path)}
                  artwork={artwork}
                  cacheItems={cacheItems}
                  onPlay={() => (hero.resume
                    ? playResume(hero.item, hero.resume)
                    : openLibrary(hero.item, { file: hero.path, autoStart: true }))}
                  onDetails={() => openLibrary(hero.item, { file: hero.path })}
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
              <TitleDialog
                key={openTitle.slug}
                title={openTitle}
                artwork={artwork}
                onPlay={(item, entry) => playPath(item, entry.member.path)}
                onClose={hideTitle}
              />
            )}

            <FridgeShares
              item={sharingItem}
              title={sharingItem ? displayTitle(sharingItem, vodMeta[sharingItem.library_id]?.manifest || detailsOf(sharingItem)) : ''}
              open={Boolean(sharingItem)}
              onOpenChange={(nextOpen) => { if (!nextOpen) setSharingItem(null); }}
            />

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
                <FridgeMetrics />
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
