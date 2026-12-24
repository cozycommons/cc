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
import ChapterList from './ChapterList.jsx';
import MediaViewer from './MediaViewer.jsx';
import VideoList from './VideoList.jsx';
import VodPlayer, { isTimeReachable } from './VodPlayer.jsx';
import VodToolbar from './VodToolbar.jsx';
import { catalogManifest } from './screening.js';
import { fetchSidecarText } from './useVodMeta.js';
import { useVodShortcuts } from './useVodShortcuts.js';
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
import { getResume, readPlaybackSpeed } from './vodResume.js';
import { videoName } from './vodSearch.js';

export default function VodTheater({
  item,
  catalog,
  details = null,
  describe,
  ticket,
  cacheItems,
  onReloadCache,
  initialFile,
  initialTime,
  initialAutoStart,
  onSelectFile,
  onShare,
  onClose,
}) {
  const [pages, setPages] = useState([]);
  const [next, setNext] = useState(null);
  const [error, setError] = useState('');
  const [currentPath, setCurrentPath] = useState(initialFile || null);
  const [autoStart, setAutoStart] = useState(Boolean(initialAutoStart));
  const [activeInitialTime, setActiveInitialTime] = useState(initialTime ?? null);
  const [vodManifest, setManifest] = useState(null);
  const [manifestSettled, setManifestSettled] = useState(false);
  const [vttChapters, setVttChapters] = useState([]);
  const [posterUrl, setPosterUrl] = useState('');
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [activeChapterIdx, setActiveChapterIdx] = useState(-1);
  const [speed, setSpeed] = useState(() => readPlaybackSpeed());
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
      setError(problem(err));
    }
  }, [fetchPage]);

  const initRef = useRef({ initialFile, initialTime, initialAutoStart });
  initRef.current = { initialFile, initialTime, initialAutoStart };

  useEffect(() => {
    setPages([]);
    setNext(null);
    setManifest(null);
    setVttChapters([]);
    setPosterUrl('');
    setCurrentPath(initRef.current.initialFile || null);
    setAutoStart(Boolean(initRef.current.initialAutoStart));
    setActiveInitialTime(initRef.current.initialTime ?? null);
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

  const shownPath = shown?.path || null;
  const shownState = shown?.state || null;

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

  const savedResume = shownPath ? getResume(item.library_id, shownPath) : null;
  const chapterTime = currentTime || activeInitialTime || (savedResume?.done ? 0 : savedResume?.t) || 0;

  useEffect(() => {
    if (chapters.length === 0) {
      setActiveChapterIdx(-1);
      return;
    }
    let nextIdx = -1;
    for (let i = 0; i < chapters.length; i += 1) {
      if (chapters[i].time <= chapterTime + 0.25) nextIdx = i;
      else break;
    }
    setActiveChapterIdx((prev) => (prev === nextIdx ? prev : nextIdx));
  }, [chapters, chapterTime]);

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
    setCurrentTime(0);
    setDownloadRequested(false);
    setActionError('');
    onSelectFile?.(member.path);
  }, [onSelectFile]);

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
    const t = Math.floor(playerRef.current?.getCurrentTime?.() || currentTime || 0);
    const chapter = activeChapterIdx >= 0 ? chapters[activeChapterIdx] : null;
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
  }, [shown, currentTime, activeChapterIdx, chapters, item.library_id, title, announce]);

  const handleKeyDown = useVodShortcuts({
    enabled: shownKind === 'video',
    onTogglePlay: () => playerRef.current?.togglePlay?.(),
    onSeekBy: (delta) => playerRef.current?.seekBy?.(delta),
    onToggleMute: () => playerRef.current?.toggleMute?.(),
    onToggleFullscreen: () => playerRef.current?.toggleFullscreen?.(),
  });

  const byline = (catalogEntry && view.detail)
    || manifest?.subtitle
    || (videos.length > 1 && shownKind === 'video' && !catalog ? videoName(shownPath, manifest) : '')
    || details?.subtitle;
  const eventLine = [manifest?.event, manifest?.recorded_at].filter(Boolean).join(' · ');

  const hasChapters = chapters.length > 0;
  const hasMultipleVideos = videos.length > 1;
  const showRail = shownKind === 'video' && (hasChapters || hasMultipleVideos);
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
  const nextVideo = videoIndex >= 0 && videoIndex < videos.length - 1 ? videos[videoIndex + 1] : null;
  const nextVideoTitle = nextVideo
    ? (manifest?.videos?.find((v) => v.path === nextVideo.path)?.title || videoTitle(nextVideo.path))
    : '';

  const checkReachable = useCallback(
    (t) => isTimeReachable(t, duration || knownDuration, shown),
    [duration, knownDuration, shown],
  );

  const chapterList = (
    <ChapterList
      chapters={chapters}
      activeIndex={activeChapterIdx}
      isReachable={checkReachable}
      onSelect={(chapter) => playerRef.current?.seekTo?.(chapter.time, chapter.title)}
    />
  );
  const videoList = (
    <VideoList
      libraryId={item.library_id}
      videos={videos}
      manifest={manifest}
      currentPath={shown?.path}
      onSelect={(member) => pickMember(member, true)}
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

  return (
    <section
      ref={sectionRef}
      className="fridge-theater"
      aria-labelledby="fridge-theater-heading"
      onKeyDown={handleKeyDown}
    >
      {error && <p role="alert" className="cc-notice cc-notice--error">{error}</p>}

      <div className="fridge-theater__grid" data-rail={showRail || railPending ? 'true' : 'false'}>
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
              refresh={() => refreshMemberPage(shown.path)}
              nextVideo={nextVideo}
              nextVideoTitle={nextVideoTitle}
              onPickVideo={(member) => pickMember(member, true)}
              onTimeChange={setCurrentTime}
              onDurationChange={setDuration}
              onSpeedChange={setSpeed}
              onAnnounce={announce}
              onDownloadHrefChange={setDownloadHref}
              onPipAvailableChange={setCanPip}
              canPin={!item.shared}
              pinned={shown.pinned}
              pinBusy={pinBusy}
              onTogglePin={handleTogglePin}
            />
          )}

          {shown && shownKind !== 'video' && (
            <MediaViewer
              item={item}
              member={shown}
              ticket={ticket}
              refresh={() => refreshMemberPage(shown.path)}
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
                    onSpeedChange={(rate) => {
                      setSpeed(rate);
                      playerRef.current?.setSpeed?.(rate);
                    }}
                    onSeekBy={(delta) => playerRef.current?.seekBy?.(delta)}
                    canPip={canPip}
                    onPip={() => playerRef.current?.togglePip?.()}
                    copied={copied}
                    onCopyMoment={handleCopyMoment}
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
                <Collapsible className="fridge-disclosure">
                  <CollapsibleTrigger>
                    Keyboard shortcuts
                    <ChevronDown aria-hidden="true" />
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <dl className="fridge-shortcuts-grid">
                      <div><dt>Space / K</dt><dd>Play or pause</dd></div>
                      <div><dt>J / ←</dt><dd>Back 10 seconds</dd></div>
                      <div><dt>L / →</dt><dd>Forward 10 seconds</dd></div>
                      <div><dt>M</dt><dd>Mute or unmute</dd></div>
                      <div><dt>F</dt><dd>Fullscreen</dd></div>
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
                    onOpenMember={(member) => pickMember(member, true)}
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
          <aside className="fridge-rail" aria-label={hasChapters && hasMultipleVideos ? 'Chapters and videos' : hasChapters ? 'Chapters' : 'Videos'}>
            {hasChapters && hasMultipleVideos ? (
              <Tabs defaultValue="chapters" className="fridge-rail__tabs">
                <div className="fridge-rail__head">
                  <TabsList>
                    <TabsTab value="chapters">Chapters</TabsTab>
                    <TabsTab value="videos">Videos</TabsTab>
                  </TabsList>
                  {stepper}
                </div>
                <TabsPanel value="chapters">{chapterList}</TabsPanel>
                <TabsPanel value="videos">{videoList}</TabsPanel>
              </Tabs>
            ) : (
              <>
                <div className="fridge-rail__head">
                  <h3>
                    {hasChapters ? 'Chapters' : catalogEntry ? 'Movies & TV' : 'Videos'}
                    {hasChapters && <span className="fridge-rail__count">{chapters.length}</span>}
                  </h3>
                  {stepper}
                </div>
                {hasChapters ? chapterList : videoList}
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
