import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs';
import { ChevronDown, ChevronLeft, ChevronRight, Share2, X } from 'lucide-react';
import { commonsRequest } from '../../components/commonsIdentity.js';
import {
  displayTitle,
  formatBytes,
  formatTime,
  mediaKind,
  memberUrl,
  problem,
  videoTitle,
} from '../fridgeContent.js';
import LibraryFiles from '../LibraryFiles.jsx';
import BookmarkList from './BookmarkList.jsx';
import ChapterBar from './ChapterBar.jsx';
import ChapterList from './ChapterList.jsx';
import MediaViewer from './MediaViewer.jsx';
import VideoList from './VideoList.jsx';
import VodPlayer, { isTimeReachable } from './VodPlayer.jsx';
import VodToolbar from './VodToolbar.jsx';
import { catalogManifest } from './screening.js';
import { fetchSidecarText } from './useVodMeta.js';
import { useVodShortcuts } from './useVodShortcuts.js';
import {
  addBookmark,
  readBookmarks,
  removeBookmark,
  renameBookmark,
} from './vodBookmarks.js';
import {
  hasNonVideoContent,
  parseVodManifest,
  parseVttChapters,
  resolveChaptersForVideo,
  resolvePosterPath,
  resolveVideoOrder,
  resolveVttPath,
} from './vodManifest.js';
import { useCapturedPoster } from './vodPosters.js';
import {
  SPEED_OPTIONS,
  getResume,
  readAutoplay,
  readCaptionPref,
  readPlaybackSpeed,
  readResumeStore,
  readTheaterMode,
  saveAutoplay,
  saveCaptionPref,
  saveTheaterMode,
  toggleWatched,
} from './vodResume.js';
import { videoName } from './vodSearch.js';
import { resolveSubtitleTracks } from './vodSubtitles.js';

function findActiveChapterIndex(chapters, time) {
  if (!chapters?.length) return -1;
  let nextIdx = -1;
  for (let i = 0; i < chapters.length; i += 1) {
    if (chapters[i].time <= time + 0.25) nextIdx = i;
    else break;
  }
  return nextIdx;
}

function pickInitialSubtitlePath(tracks, pref) {
  if (!tracks?.length || !pref || pref === 'off') return '';
  const byPath = tracks.find((tr) => tr.path === pref);
  if (byPath) return byPath.path;
  const byLang = tracks.find((tr) => tr.lang && tr.lang.toLowerCase() === String(pref).toLowerCase());
  if (byLang) return byLang.path;
  if (pref === 'on' || pref === true) return tracks[0].path;
  return '';
}

export default function VodTheater({
  item,
  catalog,
  details = null,
  initialMeta = null,
  describe,
  ticket,
  cacheItems,
  onReloadCache,
  initialFile,
  initialTime,
  initialAutoStart,
  inWatchlist = false,
  onToggleWatchlist,
  onHistoryChange,
  history = null,
  onSelectFile,
  onShare,
  onClose,
}) {
  const [pages, setPages] = useState(() => (
    initialMeta?.members?.length ? [{ cursor: '', members: initialMeta.members }] : []
  ));
  const [next, setNext] = useState(null);
  const [error, setError] = useState('');
  const [currentPath, setCurrentPath] = useState(initialFile || null);
  const [autoStart, setAutoStart] = useState(Boolean(initialAutoStart));
  const [activeInitialTime, setActiveInitialTime] = useState(initialTime ?? null);
  const [vodManifest, setManifest] = useState(() => initialMeta?.manifest || null);
  const [manifestSettled, setManifestSettled] = useState(() => Boolean(initialMeta?.manifest));
  const [vttChapters, setVttChapters] = useState([]);
  const [posterUrl, setPosterUrl] = useState(() => initialMeta?.posterUrl || '');
  const [duration, setDuration] = useState(0);
  const [activeChapterIdx, setActiveChapterIdx] = useState(-1);
  const [speed, setSpeed] = useState(() => readPlaybackSpeed());
  const [theaterMode, setTheaterMode] = useState(() => readTheaterMode());
  const [autoplay, setAutoplay] = useState(() => readAutoplay());
  const [activeSubtitlePath, setActiveSubtitlePath] = useState('');
  const [playerPhase, setPlayerPhase] = useState(() => (initialAutoStart ? 'opening' : 'idle'));
  const [canPip, setCanPip] = useState(false);
  const [downloadHref, setDownloadHref] = useState('');
  const [downloadRequested, setDownloadRequested] = useState(false);
  const [downloadBusy, setDownloadBusy] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [copied, setCopied] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [filesOpen, setFilesOpen] = useState(false);
  const [filesToggled, setFilesToggled] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [bookmarks, setBookmarks] = useState([]);
  const [localHistory, setLocalHistory] = useState(() => history || readResumeStore());

  useEffect(() => {
    if (history) setLocalHistory(history);
  }, [history]);

  const manifest = useMemo(
    () => vodManifest || (catalog ? catalogManifest(catalog) : null),
    [vodManifest, catalog],
  );

  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const sectionRef = useRef(null);
  const headingRef = useRef(null);
  const playerRef = useRef(null);
  const copyTimerRef = useRef(null);
  const prevStateRef = useRef(null);
  const currentTimeRef = useRef(initialTime ?? 0);
  const timeBusRef = useRef({ time: initialTime ?? 0, listeners: new Set() });
  const activeChapterIdxRef = useRef(-1);
  const lastSubtitlePathRef = useRef('');

  const announce = useCallback((message) => {
    setAnnouncement('');
    requestAnimationFrame(() => setAnnouncement(message));
  }, []);

  useEffect(() => {
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    sectionRef.current?.scrollIntoView?.({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    headingRef.current?.focus?.({ preventScroll: true });
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, [item.library_id]);

  const fetchPage = useCallback((cursor) => (
    commonsRequest(`/fridge/library/${encodeURIComponent(item.library_id)}/members${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
  ), [item.library_id]);

  const loadMore = useCallback(async (cursor) => {
    setError('');
    try {
      const page = await fetchPage(cursor);
      setPages((existing) => [...(cursor ? existing : []), { cursor, members: page.members || [] }]);
      setNext(page.next || null);
    } catch (err) {
      if (cursor || pagesRef.current.length === 0) setError(problem(err));
    }
  }, [fetchPage]);

  const initRef = useRef({ initialFile, initialTime, initialAutoStart, initialMeta });
  initRef.current = { initialFile, initialTime, initialAutoStart, initialMeta };

  useEffect(() => {
    const seeded = initRef.current.initialMeta;
    const seededMembers = seeded?.members?.length ? [{ cursor: '', members: seeded.members }] : [];
    setPages(seededMembers);
    pagesRef.current = seededMembers;
    setNext(null);
    setManifest(seeded?.manifest || null);
    setManifestSettled(Boolean(seeded?.manifest));
    setVttChapters([]);
    setPosterUrl(seeded?.posterUrl || '');
    setCurrentPath(initRef.current.initialFile || null);
    setAutoStart(Boolean(initRef.current.initialAutoStart));
    setActiveInitialTime(initRef.current.initialTime ?? null);
    currentTimeRef.current = initRef.current.initialTime ?? 0;
    timeBusRef.current.time = initRef.current.initialTime ?? 0;
    setFilesToggled(false);
    setActionError('');
    loadMore('');
  }, [item.library_id, loadMore]);

  const members = useMemo(() => pages.flatMap((page) => page.members), [pages]);
  const videoMembers = useMemo(
    () => members.filter((member) => mediaKind(member.content_type) === 'video'),
    [members],
  );
  const videos = useMemo(() => resolveVideoOrder(videoMembers, manifest), [videoMembers, manifest]);
  const hasVodJson = useMemo(() => members.some((m) => m.path === 'vod.json'), [members]);
  const membersRef = useRef(members);
  membersRef.current = members;

  useEffect(() => {
    if (!hasVodJson) {
      setManifest(null);
      setManifestSettled(true);
      return undefined;
    }
    const controller = new AbortController();
    fetchSidecarText(item.library_id, 'vod.json', controller.signal).then((text) => {
      if (controller.signal.aborted) return;
      if (text) setManifest(parseVodManifest(text, membersRef.current));
      setManifestSettled(true);
    });
    return () => controller.abort();
  }, [item.library_id, hasVodJson]);

  useEffect(() => {
    if (members.length === 0) return;
    if (!filesToggled) {
      setFilesOpen(!manifest && hasNonVideoContent(members, manifest));
    }
  }, [members, manifest, filesToggled]);

  useEffect(() => {
    if (members.length === 0) return;
    if (currentPath && members.some((m) => m.path === currentPath)) return;
    const fallback = (item.entry && members.find((m) => m.path === item.entry))
      || videos[0]
      || members[0];
    if (fallback) {
      setCurrentPath(fallback.path);
    }
  }, [members, videos, item.entry, currentPath]);

  const shown = useMemo(
    () => (currentPath ? members.find((m) => m.path === currentPath) || null : null),
    [members, currentPath],
  );
  const shownKind = shown ? mediaKind(shown.content_type) : null;
  const videoIndex = shown ? videos.findIndex((v) => v.path === shown.path) : -1;

  const currentVideoMeta = useMemo(
    () => (shown && manifest?.videos ? manifest.videos.find((v) => v.path === shown.path) || null : null),
    [manifest, shown],
  );
  const knownDuration = currentVideoMeta?.duration_s || (videos.length === 1 ? manifest?.duration_s : null) || 0;
  const effectiveDuration = duration || knownDuration || 0;

  const shownPath = shown?.path || null;
  const shownState = shown?.state || null;

  useEffect(() => {
    if (!shownPath || shownKind !== 'video') {
      setBookmarks([]);
      return;
    }
    setBookmarks(readBookmarks(item.library_id, shownPath));
  }, [item.library_id, shownPath, shownKind]);

  const subtitleTracks = useMemo(
    () => (shownPath && shownKind === 'video'
      ? resolveSubtitleTracks(members, manifest, shownPath, videos.length)
      : []),
    [members, manifest, shownPath, shownKind, videos.length],
  );

  useEffect(() => {
    if (subtitleTracks.length === 0) {
      setActiveSubtitlePath('');
      return;
    }
    const pref = readCaptionPref();
    const chosenPath = pickInitialSubtitlePath(subtitleTracks, pref);
    setActiveSubtitlePath(chosenPath);
    if (chosenPath) lastSubtitlePathRef.current = chosenPath;
  }, [item.library_id, shownPath, subtitleTracks]);

  useEffect(() => {
    if (!shownPath || shownKind !== 'video') {
      setVttChapters([]);
      return undefined;
    }
    const manifestChapters = resolveChaptersForVideo(manifest, shownPath, []);
    if (manifestChapters.length > 0) {
      setVttChapters([]);
      return undefined;
    }
    const vttPath = resolveVttPath(members, shownPath, videos.length);
    if (!vttPath) {
      setVttChapters([]);
      return undefined;
    }
    const controller = new AbortController();
    fetchSidecarText(item.library_id, vttPath, controller.signal).then((text) => {
      if (!controller.signal.aborted && text) {
        setVttChapters(parseVttChapters(text, knownDuration || null));
      }
    });
    return () => controller.abort();
  }, [item.library_id, shownPath, shownKind, manifest, members, videos.length, knownDuration]);

  const chapters = useMemo(
    () => (shown && shownKind === 'video' ? resolveChaptersForVideo(manifest, shown.path, vttChapters) : []),
    [manifest, shown, shownKind, vttChapters],
  );
  const chaptersRef = useRef(chapters);
  chaptersRef.current = chapters;

  const posterPath = useMemo(
    () => resolvePosterPath(members, manifest, shownKind === 'video' ? shown?.path : null),
    [members, manifest, shown?.path, shownKind],
  );

  const captured = useCapturedPoster(item.library_id, shownPath);

  const posterMember = useMemo(
    () => (posterPath ? members.find((m) => m.path === posterPath) || null : null),
    [members, posterPath],
  );

  const refreshMemberPage = useCallback(async (targetPath = currentPath) => {
    const index = pagesRef.current.findIndex((page) => page.members.some((m) => m.path === targetPath));
    const pageIndex = index >= 0 ? index : 0;
    if (!pagesRef.current[pageIndex]) return;
    const page = await fetchPage(pagesRef.current[pageIndex].cursor).catch(() => null);
    if (page) {
      setPages((existing) => existing.map((entry, at) => (at === pageIndex ? { ...entry, members: page.members || [] } : entry)));
    }
  }, [currentPath, fetchPage]);

  const posterState = posterMember?.state || null;

  useEffect(() => {
    if (!posterPath || !posterState) {
      setPosterUrl('');
      return undefined;
    }
    let active = true;
    if (posterState === 'hot') {
      ticket(item.library_id).then((base) => {
        if (active) setPosterUrl(memberUrl(base, posterPath) || '');
      }).catch(() => {});
      return () => { active = false; };
    }
    setPosterUrl('');
    if (posterState === 'cold') {
      commonsRequest(`/fridge/library/${encodeURIComponent(item.library_id)}/warm`, {
        method: 'POST',
        body: { paths: [posterPath] },
      }).then(() => { if (active) refreshMemberPage(posterPath); }).catch(() => {});
    }
    const timer = setInterval(() => { refreshMemberPage(posterPath); }, 5000);
    return () => { active = false; clearInterval(timer); };
  }, [item.library_id, posterPath, posterState, ticket, refreshMemberPage]);

  // Seed initial active chapter index on discrete chapter/video/initialTime changes (never per timeupdate)
  useEffect(() => {
    const saved = shownPath ? getResume(item.library_id, shownPath) : null;
    const seedTime = currentTimeRef.current || activeInitialTime || (saved?.done ? 0 : saved?.t) || 0;
    const nextIdx = findActiveChapterIndex(chapters, seedTime);
    activeChapterIdxRef.current = nextIdx;
    setActiveChapterIdx((prev) => (prev === nextIdx ? prev : nextIdx));
  }, [chapters, item.library_id, shownPath, activeInitialTime]);

  // Stable timeupdate callback: zero VodTheater re-renders while inside the same chapter!
  const handleTimeChange = useCallback((t) => {
    currentTimeRef.current = t;
    timeBusRef.current.time = t;
    for (const listener of timeBusRef.current.listeners) listener(t);
    const nextIdx = findActiveChapterIndex(chaptersRef.current, t);
    if (nextIdx !== activeChapterIdxRef.current) {
      activeChapterIdxRef.current = nextIdx;
      setActiveChapterIdx(nextIdx);
    }
  }, []);

  useEffect(() => {
    if (!shownState) return;
    if (downloadRequested && prevStateRef.current !== 'hot' && shownState === 'hot') {
      setDownloadRequested(false);
      announce('Ready to download.');
    }
    prevStateRef.current = shownState;
  }, [shownState, downloadRequested, announce]);

  useEffect(() => {
    if (!downloadRequested || !shownPath || shownState === 'hot') return undefined;
    const timer = setInterval(() => { refreshMemberPage(shownPath); }, 5000);
    return () => clearInterval(timer);
  }, [downloadRequested, shownPath, shownState, refreshMemberPage]);

  const pickMember = useCallback((member, shouldAutoStart = true) => {
    setCurrentPath(member.path);
    setAutoStart(shouldAutoStart);
    setActiveInitialTime(null);
    currentTimeRef.current = 0;
    timeBusRef.current.time = 0;
    for (const listener of timeBusRef.current.listeners) listener(0);
    activeChapterIdxRef.current = -1;
    setActiveChapterIdx(-1);
    setDownloadRequested(false);
    setActionError('');
    onSelectFile?.(member.path);
  }, [onSelectFile]);

  const handlePickVideoAuto = useCallback((member) => {
    pickMember(member, true);
  }, [pickMember]);

  const handlePrewarmNext = useCallback(async (targetVideo) => {
    if (!targetVideo || targetVideo.state !== 'cold') return;
    try {
      await commonsRequest(`/fridge/library/${encodeURIComponent(item.library_id)}/warm`, {
        method: 'POST',
        body: { paths: [targetVideo.path] },
      });
      await Promise.all([refreshMemberPage(targetVideo.path), onReloadCache?.()]);
    } catch {
      // Background pre-warming is best-effort and must never interrupt playback.
    }
  }, [item.library_id, refreshMemberPage, onReloadCache]);

  const handleTogglePin = useCallback(async () => {
    if (!shown || item.shared) return;
    setPinBusy(true);
    setActionError('');
    try {
      if (shown.state === 'cold') {
        await commonsRequest(`/fridge/library/${encodeURIComponent(item.library_id)}/warm`, {
          method: 'POST',
          body: { paths: [shown.path] },
        });
      }
      const latestCache = await onReloadCache?.();
      const pool = latestCache?.items || cacheItems || [];
      const found = pool.find((entry) => entry.library_id === item.library_id && entry.path === shown.path);
      if (!found) {
        setActionError('Could not locate this file in the hot cache yet. Try again in a moment.');
        return;
      }
      const action = shown.pinned ? 'unpin' : 'pin';
      await commonsRequest(`/fridge/cache/${encodeURIComponent(found.item_id)}/${action}`, {
        method: 'POST',
        body: {},
      });
      await Promise.all([refreshMemberPage(shown.path), onReloadCache?.()]);
    } catch (err) {
      setActionError(problem(err));
    } finally {
      setPinBusy(false);
    }
  }, [shown, item.library_id, item.shared, cacheItems, onReloadCache, refreshMemberPage]);

  const handleThawForDownload = useCallback(async () => {
    if (!shown) return;
    setDownloadBusy(true);
    setActionError('');
    try {
      await commonsRequest(`/fridge/library/${encodeURIComponent(item.library_id)}/warm`, {
        method: 'POST',
        body: { paths: [shown.path] },
      });
      setDownloadRequested(true);
      await Promise.all([refreshMemberPage(shown.path), onReloadCache?.()]);
      announce('Thawing started for download.');
    } catch (err) {
      setActionError(problem(err));
    } finally {
      setDownloadBusy(false);
    }
  }, [shown, item.library_id, refreshMemberPage, onReloadCache, announce]);

  const catalogEntry = catalog?.find((entry) => entry.member && entry.member.path === shownPath) || null;
  const view = describe(shownPath, vodManifest);
  const title = catalogEntry ? view.title : displayTitle(item, manifest || details);

  const handleCopyMoment = useCallback(async () => {
    if (!shown) return;
    const t = Math.floor(playerRef.current?.getCurrentTime?.() || currentTimeRef.current || 0);
    const chapter = activeChapterIdxRef.current >= 0 ? chaptersRef.current[activeChapterIdxRef.current] : null;
    const url = new URL('/fridge', window.location.origin);
    url.searchParams.set('library', item.library_id);
    url.searchParams.set('file', shown.path);
    url.searchParams.set('t', String(t));
    const header = [formatTime(t), chapter?.title, title].filter(Boolean).join(' · ');
    const payload = `${header}\n${url.href}`;
    try {
      await navigator.clipboard?.writeText?.(payload);
      setCopied(true);
      announce('Copied moment link.');
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setActionError('Could not copy to clipboard.');
    }
  }, [shown, item.library_id, title, announce]);

  const handleAddBookmark = useCallback(() => {
    if (!shown || shownKind !== 'video') return;
    const t = Math.floor(playerRef.current?.getCurrentTime?.() || currentTimeRef.current || 0);
    const chapter = activeChapterIdxRef.current >= 0 ? chaptersRef.current[activeChapterIdxRef.current] : null;
    const label = chapter?.title || `Moment at ${formatTime(t)}`;
    addBookmark(item.library_id, shown.path, { t, label });
    setBookmarks(readBookmarks(item.library_id, shown.path));
    playerRef.current?.showHud?.({ icon: 'bookmark', label: 'Saved moment', detail: formatTime(t) });
    announce(`Saved moment at ${formatTime(t)}.`);
  }, [shown, shownKind, item.library_id, announce]);

  const handleRenameBookmark = useCallback((id, nextLabel) => {
    if (!shownPath) return;
    renameBookmark(item.library_id, shownPath, id, nextLabel);
    setBookmarks(readBookmarks(item.library_id, shownPath));
  }, [item.library_id, shownPath]);

  const handleRemoveBookmark = useCallback((id) => {
    if (!shownPath) return;
    removeBookmark(item.library_id, shownPath, id);
    setBookmarks(readBookmarks(item.library_id, shownPath));
    announce('Removed saved moment.');
  }, [item.library_id, shownPath, announce]);

  const handleCopyBookmark = useCallback(async (bookmark) => {
    if (!shownPath || !bookmark) return;
    const url = new URL('/fridge', window.location.origin);
    url.searchParams.set('library', item.library_id);
    url.searchParams.set('file', shownPath);
    url.searchParams.set('t', String(Math.floor(bookmark.t)));
    const payload = `${formatTime(bookmark.t)} · ${bookmark.label} · ${title}\n${url.href}`;
    try {
      await navigator.clipboard?.writeText?.(payload);
      announce('Copied moment link.');
    } catch {
      setActionError('Could not copy to clipboard.');
    }
  }, [item.library_id, shownPath, title, announce]);

  const handleSelectBookmark = useCallback((bookmark) => {
    playerRef.current?.seekTo?.(bookmark.t, bookmark.label);
  }, []);

  const handleSpeedChange = useCallback((rate) => {
    setSpeed(rate);
    playerRef.current?.setSpeed?.(rate);
    playerRef.current?.showHud?.({ icon: 'speed', label: `${rate}×` });
  }, []);

  const handleSeekBy = useCallback((delta) => {
    playerRef.current?.seekBy?.(delta);
    playerRef.current?.showHud?.({
      icon: delta < 0 ? 'rewind' : 'forward',
      label: delta < 0 ? `−${Math.abs(delta)}s` : `+${delta}s`,
    });
  }, []);

  const handlePip = useCallback(() => {
    playerRef.current?.togglePip?.();
  }, []);

  const handleAutoplayChange = useCallback((nextValue) => {
    const clean = Boolean(nextValue);
    setAutoplay(clean);
    saveAutoplay(clean);
    announce(clean ? 'Autoplay enabled.' : 'Autoplay disabled.');
  }, [announce]);

  const theaterModeRef = useRef(theaterMode);
  theaterModeRef.current = theaterMode;

  const handleToggleTheaterMode = useCallback(() => {
    const nextValue = !theaterModeRef.current;
    theaterModeRef.current = nextValue;
    setTheaterMode(nextValue);
    saveTheaterMode(nextValue);
    playerRef.current?.showHud?.({
      icon: 'theater',
      label: nextValue ? 'Cinema mode' : 'Default view',
    });
    announce(nextValue ? 'Cinema mode on.' : 'Cinema mode off.');
  }, [announce]);

  const handleSelectSubtitle = useCallback((nextPath) => {
    const clean = nextPath || '';
    setActiveSubtitlePath(clean);
    if (clean) {
      lastSubtitlePathRef.current = clean;
      const track = subtitleTracks.find((tr) => tr.path === clean);
      saveCaptionPref(track?.lang || clean);
      playerRef.current?.showHud?.({ icon: 'captions', label: track ? `CC · ${track.label}` : 'CC On' });
      announce(track ? `Subtitles: ${track.label}.` : 'Subtitles on.');
    } else {
      saveCaptionPref('');
      playerRef.current?.showHud?.({ icon: 'captions', label: 'CC Off' });
      announce('Subtitles off.');
    }
  }, [subtitleTracks, announce]);

  const handleToggleCaptions = useCallback(() => {
    if (subtitleTracks.length === 0) return;
    if (activeSubtitlePath) {
      handleSelectSubtitle('');
    } else {
      const preferred = subtitleTracks.find((tr) => tr.path === lastSubtitlePathRef.current) || subtitleTracks[0];
      handleSelectSubtitle(preferred.path);
    }
  }, [subtitleTracks, activeSubtitlePath, handleSelectSubtitle]);

  const handleStepChapter = useCallback((delta) => {
    const list = chaptersRef.current;
    if (!list.length) return;
    const cur = activeChapterIdxRef.current;
    const nextIdx = delta > 0
      ? Math.min(list.length - 1, cur + 1)
      : Math.max(0, cur <= 0 ? 0 : cur - 1);
    const chapter = list[nextIdx];
    if (!chapter) return;
    playerRef.current?.seekTo?.(chapter.time, chapter.title);
    playerRef.current?.showHud?.({
      icon: delta < 0 ? 'prev' : 'next',
      label: chapter.title,
      detail: formatTime(chapter.time),
    });
  }, []);

  const handleResumeChange = useCallback(() => {
    setLocalHistory(readResumeStore());
    onHistoryChange?.();
  }, [onHistoryChange]);

  const handleToggleWatched = useCallback((member, durationS) => {
    if (!member) return;
    toggleWatched(item.library_id, member.path, durationS);
    setLocalHistory(readResumeStore());
    onHistoryChange?.();
  }, [item.library_id, onHistoryChange]);

  const prevVideo = videoIndex > 0 ? videos[videoIndex - 1] : null;
  const nextVideo = videoIndex >= 0 && videoIndex < videos.length - 1 ? videos[videoIndex + 1] : null;
  const nextVideoTitle = nextVideo
    ? (manifest?.videos?.find((v) => v.path === nextVideo.path)?.title || videoTitle(nextVideo.path))
    : '';

  useVodShortcuts({
    enabled: shownKind === 'video',
    isPlaying: playerPhase === 'playing',
    onTogglePlay: () => {
      const result = playerRef.current?.togglePlay?.();
      if (result === 'play' || result === 'pause') {
        playerRef.current?.showHud?.({ icon: result, label: result === 'play' ? 'Play' : 'Paused' });
      }
    },
    onSeekBy: handleSeekBy,
    onSeekPercent: (ratio) => {
      const target = playerRef.current?.seekPercent?.(ratio);
      if (target !== null && target !== undefined) {
        playerRef.current?.showHud?.({
          icon: 'forward',
          label: `${Math.round(ratio * 100)}%`,
          detail: formatTime(target),
        });
      }
    },
    onToggleMute: () => {
      const muted = playerRef.current?.toggleMute?.();
      if (typeof muted === 'boolean') {
        playerRef.current?.showHud?.({
          icon: muted ? 'mute' : 'volume',
          label: muted ? 'Muted' : 'Unmuted',
        });
      }
    },
    onAdjustVolume: (delta) => {
      const pct = playerRef.current?.adjustVolume?.(delta);
      if (typeof pct === 'number') {
        playerRef.current?.showHud?.({
          icon: pct === 0 ? 'mute' : 'volume',
          label: `Volume ${pct}%`,
        });
      }
    },
    onToggleFullscreen: () => playerRef.current?.toggleFullscreen?.(),
    onStepSpeed: (delta) => {
      const idx = SPEED_OPTIONS.indexOf(speed);
      const currentIdx = idx >= 0 ? idx : SPEED_OPTIONS.indexOf(1);
      const nextIdx = Math.max(0, Math.min(SPEED_OPTIONS.length - 1, currentIdx + delta));
      const nextRate = SPEED_OPTIONS[nextIdx];
      if (nextRate !== speed) handleSpeedChange(nextRate);
    },
    onStepChapter: handleStepChapter,
    onNextVideo: nextVideo ? () => pickMember(nextVideo, true) : undefined,
    onPrevVideo: prevVideo ? () => pickMember(prevVideo, true) : undefined,
    onToggleTheaterMode: handleToggleTheaterMode,
    onToggleCaptions: handleToggleCaptions,
    onAddBookmark: handleAddBookmark,
    onToggleShortcutsHelp: () => setShortcutsOpen((open) => !open),
  });

  const byline = (catalogEntry && view.detail)
    || manifest?.subtitle
    || (videos.length > 1 && shownKind === 'video' && !catalog ? videoName(shownPath, manifest) : '')
    || details?.subtitle;
  const eventLine = [manifest?.event, manifest?.recorded_at].filter(Boolean).join(' · ');

  const hasChapters = chapters.length > 0;
  const hasMultipleVideos = videos.length > 1;
  const hasBookmarks = bookmarks.length > 0;
  const showRail = shownKind === 'video' && (hasChapters || hasMultipleVideos || hasBookmarks);
  const pending = !error && (pages.length === 0 || (hasVodJson && !manifestSettled));
  const railPending = pending && !showRail && (!shown || shownKind === 'video');
  const facts = [
    knownDuration > 0 && formatTime(knownDuration),
    catalogEntry && catalogEntry.kind !== 'Other' && catalogEntry.kind,
    formatBytes(catalogEntry ? shown.size : item.bytes),
    hasMultipleVideos && !catalogEntry && `${videos.length} videos`,
    hasChapters && `${chapters.length} chapters`,
    item.shared && `Shared${item.owner_name ? ` by ${item.owner_name}` : ''}`,
  ].filter(Boolean).join(' · ');

  const checkReachable = useCallback(
    (t) => isTimeReachable(t, duration || knownDuration, shown),
    [duration, knownDuration, shown],
  );

  const handleSelectChapter = useCallback((chapter) => {
    playerRef.current?.seekTo?.(chapter.time, chapter.title);
  }, []);

  const handleSeekBar = useCallback((t, label) => {
    playerRef.current?.seekTo?.(t, label);
  }, []);

  const handleRefreshShown = useCallback(() => {
    refreshMemberPage(shownPath);
  }, [refreshMemberPage, shownPath]);

  const chapterList = (
    <ChapterList
      chapters={chapters}
      activeIndex={activeChapterIdx}
      isReachable={checkReachable}
      onSelect={handleSelectChapter}
    />
  );
  const videoList = (
    <VideoList
      libraryId={item.library_id}
      videos={videos}
      manifest={manifest}
      currentPath={shown?.path}
      history={localHistory}
      onSelect={handlePickVideoAuto}
      onToggleWatched={handleToggleWatched}
    />
  );
  const bookmarkList = (
    <BookmarkList
      bookmarks={bookmarks}
      onSelect={handleSelectBookmark}
      onRename={handleRenameBookmark}
      onCopy={handleCopyBookmark}
      onRemove={handleRemoveBookmark}
    />
  );
  const stepper = hasMultipleVideos && videoIndex >= 0 && (
    <div className="fridge-stepper" role="group" aria-label="Videos">
      <Button
        type="button"
        variant="ghost"
        className="fridge-pill fridge-pill--ghost fridge-pill--icon"
        aria-label="Previous"
        disabled={videoIndex === 0}
        onClick={() => pickMember(videos[videoIndex - 1], true)}
      >
        <ChevronLeft aria-hidden="true" />
      </Button>
      <span>{videoIndex + 1} of {videos.length}</span>
      <Button
        type="button"
        variant="ghost"
        className="fridge-pill fridge-pill--ghost fridge-pill--icon"
        aria-label="Next"
        disabled={videoIndex === videos.length - 1}
        onClick={() => pickMember(videos[videoIndex + 1], true)}
      >
        <ChevronRight aria-hidden="true" />
      </Button>
    </div>
  );

  const railTabs = [
    hasChapters && { value: 'chapters', label: 'Chapters', panel: chapterList },
    hasMultipleVideos && { value: 'videos', label: 'Videos', panel: videoList },
    hasBookmarks && { value: 'moments', label: `Moments (${bookmarks.length})`, panel: bookmarkList },
  ].filter(Boolean);

  const railAriaLabel = [
    hasChapters && 'Chapters',
    hasMultipleVideos && 'videos',
    hasBookmarks && 'moments',
  ].filter(Boolean).join(' and ') || 'Chapters';

  const mediaTitle = catalogEntry
    ? view.title
    : (videos.length > 1 && shownPath ? videoName(shownPath, manifest) : title);
  const mediaArtist = byline || title;
  const mediaAlbum = videos.length > 1 ? title : (manifest?.event || '');

  return (
    <section
      ref={sectionRef}
      className="fridge-theater"
      data-wide={theaterMode ? 'true' : 'false'}
      aria-labelledby="fridge-theater-heading"
    >
      {error && <p role="alert" className="cc-notice cc-notice--error">{error}</p>}

      <div
        className="fridge-theater__grid"
        data-rail={showRail || railPending ? 'true' : 'false'}
        data-wide={theaterMode ? 'true' : 'false'}
      >
        <div className="fridge-theater__main">
          {!shown && pending && <div className="fridge-stage fridge-stage--pending" aria-hidden="true" />}

          {shown && shownKind === 'video' && (
            <VodPlayer
              ref={playerRef}
              item={item}
              member={shown}
              posterUrl={posterUrl || view.wide || (catalogEntry || view.portrait ? '' : captured)}
              portraitUrl={posterUrl ? '' : view.portrait}
              thumbIds={catalogEntry ? [catalogEntry.id] : undefined}
              canCapture={!posterPath}
              artSeed={catalogEntry ? `${item.library_id}/${shown.path}` : item.library_id}
              knownDuration={knownDuration}
              autoStart={autoStart}
              initialTime={activeInitialTime}
              ticket={ticket}
              refresh={handleRefreshShown}
              prevVideo={prevVideo}
              nextVideo={nextVideo}
              nextVideoTitle={nextVideoTitle}
              onPickVideo={handlePickVideoAuto}
              onPrewarmNext={handlePrewarmNext}
              autoplay={autoplay}
              onAutoplayChange={handleAutoplayChange}
              subtitleTracks={subtitleTracks}
              activeSubtitlePath={activeSubtitlePath}
              mediaTitle={mediaTitle}
              mediaArtist={mediaArtist}
              mediaAlbum={mediaAlbum}
              onTimeChange={handleTimeChange}
              onDurationChange={setDuration}
              onSpeedChange={setSpeed}
              onPhaseChange={setPlayerPhase}
              onResumeChange={handleResumeChange}
              onAnnounce={announce}
              onDownloadHrefChange={setDownloadHref}
              onPipAvailableChange={setCanPip}
              canPin={!item.shared}
              pinned={shown.pinned}
              pinBusy={pinBusy}
              onTogglePin={handleTogglePin}
            />
          )}

          {shown && shownKind === 'video' && hasChapters && effectiveDuration > 0 && (
            <ChapterBar
              chapters={chapters}
              activeIndex={activeChapterIdx}
              duration={effectiveDuration}
              timeBusRef={timeBusRef}
              bookmarks={bookmarks}
              isReachable={checkReachable}
              onSeek={handleSeekBar}
              onStepChapter={handleStepChapter}
            />
          )}

          {shown && shownKind !== 'video' && (
            <MediaViewer
              item={item}
              member={shown}
              ticket={ticket}
              refresh={handleRefreshShown}
            />
          )}

          <div className="fridge-watch">
            <div className="fridge-watch__head">
              <h2 id="fridge-theater-heading" ref={headingRef} tabIndex={-1} className="fridge-watch__title">
                {title}
              </h2>
              <Button
                type="button"
                variant="ghost"
                className="fridge-pill fridge-pill--ghost fridge-pill--icon"
                onClick={onClose}
                aria-label={`Close ${title}`}
                title="Close"
              >
                <X aria-hidden="true" />
              </Button>
            </div>

            <div className="fridge-watch__row">
              {(byline || eventLine) && (
                <div className="fridge-watch__byline">
                  {byline && <p className="fridge-watch__artist">{byline}</p>}
                  {eventLine && <p className="fridge-watch__event">{eventLine}</p>}
                </div>
              )}
              {shown && shownKind === 'video' ? (
                <div className="fridge-watch__actions">
                  <VodToolbar
                    member={shown}
                    speed={speed}
                    onSpeedChange={handleSpeedChange}
                    onSeekBy={handleSeekBy}
                    canPip={canPip}
                    onPip={handlePip}
                    copied={copied}
                    onCopyMoment={handleCopyMoment}
                    onAddBookmark={handleAddBookmark}
                    subtitleTracks={subtitleTracks}
                    activeSubtitlePath={activeSubtitlePath}
                    onSelectSubtitle={handleSelectSubtitle}
                    hasMultipleVideos={hasMultipleVideos}
                    autoplay={autoplay}
                    onAutoplayChange={handleAutoplayChange}
                    inWatchlist={inWatchlist}
                    onToggleWatchlist={onToggleWatchlist}
                    theaterMode={theaterMode}
                    onToggleTheaterMode={handleToggleTheaterMode}
                    canPin={!item.shared}
                    pinned={shown.pinned}
                    pinBusy={pinBusy}
                    onTogglePin={handleTogglePin}
                    downloadHref={downloadHref}
                    onThawForDownload={handleThawForDownload}
                    downloadBusy={downloadBusy}
                    onShare={item.shared ? undefined : onShare}
                  />
                </div>
              ) : !item.shared && (
                <Button type="button" variant="ghost" className="fridge-pill" onClick={onShare}>
                  <Share2 aria-hidden="true" />
                  Share
                </Button>
              )}
            </div>

            {actionError && <p role="alert" className="cc-notice cc-notice--error">{actionError}</p>}

            <div className="fridge-about">
              <p className="fridge-about__facts">{facts}</p>
              {view.synopsis && <p className="fridge-about__venue">{view.synopsis}</p>}
              {manifest?.venue && <p className="fridge-about__venue">{manifest.venue}</p>}
              {manifest?.tags?.length > 0 && (
                <ul className="fridge-about__tags" aria-label="Tags">
                  {manifest.tags.map((tag) => <li key={tag}>#{tag.replace(/\s+/g, '')}</li>)}
                </ul>
              )}
              {shownKind === 'video' && (
                <Collapsible
                  className="fridge-disclosure"
                  open={shortcutsOpen}
                  onOpenChange={setShortcutsOpen}
                >
                  <CollapsibleTrigger>
                    Keyboard shortcuts
                    <ChevronDown aria-hidden="true" />
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <dl className="fridge-shortcuts-grid">
                      <div><dt>Space / K</dt><dd>Play or pause</dd></div>
                      <div><dt>J / ←</dt><dd>Back 10 seconds</dd></div>
                      <div><dt>L / →</dt><dd>Forward 10 seconds</dd></div>
                      <div><dt>0–9</dt><dd>Jump to 0%–90%</dd></div>
                      <div><dt>↑ / ↓</dt><dd>Volume up or down</dd></div>
                      <div><dt>&lt; / &gt;</dt><dd>Decrease or increase speed</dd></div>
                      <div><dt>[ / ]</dt><dd>Previous or next chapter</dd></div>
                      <div><dt>Shift+N / P</dt><dd>Next or previous video</dd></div>
                      <div><dt>M</dt><dd>Mute or unmute</dd></div>
                      <div><dt>F</dt><dd>Fullscreen</dd></div>
                      <div><dt>T</dt><dd>Cinema mode</dd></div>
                      <div><dt>C</dt><dd>Toggle captions</dd></div>
                      <div><dt>B</dt><dd>Save moment</dd></div>
                      <div><dt>?</dt><dd>Toggle shortcuts help</dd></div>
                    </dl>
                  </CollapsiblePanel>
                </Collapsible>
              )}
              <Collapsible
                className="fridge-disclosure"
                open={filesOpen}
                onOpenChange={(nextOpen) => {
                  setFilesToggled(true);
                  setFilesOpen(nextOpen);
                }}
              >
                <CollapsibleTrigger>
                  All files ({item.member_count})
                  <ChevronDown aria-hidden="true" />
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <LibraryFiles
                    item={item}
                    members={members}
                    videoCount={videos.length}
                    currentPath={shown?.path}
                    onOpenMember={handlePickVideoAuto}
                    next={next}
                    onLoadMore={loadMore}
                  />
                </CollapsiblePanel>
              </Collapsible>
            </div>
          </div>
        </div>

        {railPending && <div className="fridge-rail fridge-rail--pending" aria-hidden="true" />}

        {showRail && (
          <aside className="fridge-rail" aria-label={railAriaLabel}>
            {railTabs.length > 1 ? (
              <Tabs defaultValue={railTabs[0].value} className="fridge-rail__tabs">
                <div className="fridge-rail__head">
                  <TabsList>
                    {railTabs.map((tab) => (
                      <TabsTab key={tab.value} value={tab.value}>{tab.label}</TabsTab>
                    ))}
                  </TabsList>
                  {stepper}
                </div>
                {railTabs.map((tab) => (
                  <TabsPanel key={tab.value} value={tab.value}>{tab.panel}</TabsPanel>
                ))}
              </Tabs>
            ) : (
              <>
                <div className="fridge-rail__head">
                  <h3>
                    {hasChapters
                      ? 'Chapters'
                      : hasMultipleVideos
                        ? (catalogEntry ? 'Movies & TV' : 'Videos')
                        : 'Moments'}
                    {hasChapters && <span className="fridge-rail__count">{chapters.length}</span>}
                    {!hasChapters && !hasMultipleVideos && hasBookmarks && (
                      <span className="fridge-rail__count">{bookmarks.length}</span>
                    )}
                  </h3>
                  {stepper}
                </div>
                {hasChapters ? chapterList : hasMultipleVideos ? videoList : bookmarkList}
              </>
            )}
          </aside>
        )}
      </div>

      <div role="status" aria-live="polite" className="cc-fridge-visually-hidden">
        {announcement}
      </div>
    </section>
  );
}
