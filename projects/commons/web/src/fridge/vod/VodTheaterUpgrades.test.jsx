import React, { Profiler } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChapterBar from './ChapterBar.jsx';
import ChapterList from './ChapterList.jsx';
import PlayerHud from './PlayerHud.jsx';
import ThawOverlay from './ThawOverlay.jsx';
import UpNextOverlay from './UpNextOverlay.jsx';
import VideoList from './VideoList.jsx';
import VodTheater from './VodTheater.jsx';
import { useMediaSession } from './useMediaSession.js';
import { saveResume } from './vodResume.js';

const mocked = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../components/commonsIdentity.js', () => ({
  commonsRequest: (...args) => mocked.request(...args),
}));

const BASE = 'https://api.example.test/fridge/c/T0k3n_-/';

function makeItem(overrides = {}) {
  return {
    library_id: 'LIB1',
    label: 'festival-2026',
    kind: 'media',
    entry: 'ep1.mp4',
    member_count: 5,
    bytes: 2 * 1024 ** 3,
    published_at: '2026-12-20T00:00:00Z',
    ...overrides,
  };
}

function makeMembers() {
  return [
    { path: 'ep1.mp4', size: 1000, content_type: 'video/mp4', state: 'hot', bytes_ready: 1000, pinned: false },
    { path: 'ep2.mp4', size: 1000, content_type: 'video/mp4', state: 'cold', bytes_ready: 0, pinned: false },
    { path: 'poster.jpg', size: 500, content_type: 'image/jpeg', state: 'hot', bytes_ready: 500, pinned: false },
    { path: 'ep1.en.vtt', size: 200, content_type: 'text/vtt', state: 'hot', bytes_ready: 200, pinned: false },
    { path: 'vod.json', size: 300, content_type: 'application/json', state: 'hot', bytes_ready: 300, pinned: false },
  ];
}

function makeManifest() {
  return {
    version: 1,
    title: 'Festival 2026',
    subtitle: 'Live Archive',
    event: 'Main Stage',
    poster: 'poster.jpg',
    videos: [
      {
        path: 'ep1.mp4',
        title: 'Episode 1',
        duration_s: 1000,
        chapters: [
          { time: 0, title: 'Intro' },
          { time: 100, title: 'Early Track' },
          { time: 500, title: 'Finale' },
        ],
      },
      {
        path: 'ep2.mp4',
        title: 'Episode 2',
        duration_s: 900,
      },
    ],
  };
}

function serveTheater(members, manifest = makeManifest(), overrides = {}) {
  const routes = {
    '/fridge/library/LIB1/members': () => ({ members, next: null }),
    '/fridge/library/LIB1/sidecar?path=vod.json': () => ({ path: 'vod.json', text: JSON.stringify(manifest) }),
    '/fridge/library/LIB1/sidecar?path=ep1.en.vtt': () => ({
      path: 'ep1.en.vtt',
      text: 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello festival!\n',
    }),
    '/fridge/library/LIB1/warm': (opts) => ({
      items: (opts?.body?.paths || []).map((p) => ({ path: p, state: 'queued' })),
    }),
    ...overrides,
  };
  mocked.request.mockImplementation(async (path, opts) => {
    const handler = routes[path];
    if (!handler) throw new Error(`unexpected ${path}`);
    return handler(opts);
  });
}

function renderTheater(props = {}) {
  const item = props.item || makeItem();
  const ticket = props.ticket || vi.fn().mockResolvedValue(BASE);
  const describe = props.describe || (() => ({ title: 'Festival 2026', detail: '', wide: '', portrait: '', synopsis: '' }));
  return render(
    <VodTheater
      item={item}
      catalog={null}
      describe={describe}
      ticket={ticket}
      cacheItems={[]}
      onReloadCache={vi.fn().mockResolvedValue({ items: [] })}
      onSelectFile={vi.fn()}
      onShare={vi.fn()}
      onClose={vi.fn()}
      {...props}
    />,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  mocked.request.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ThawOverlay clean copy', () => {
  it('renders clean queued, filling-with-bytes, and generic thawing messages without redundant status prefix', () => {
    const { rerender } = render(
      <ThawOverlay member={{ state: 'queued', size: 1000, bytes_ready: 0 }} />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Thawing from your freezer: Queued. Retrying every few seconds.');

    rerender(
      <ThawOverlay member={{ state: 'filling', size: 1000, bytes_ready: 420 }} etaText="about 2 min left" />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Thawing from your freezer · 42%. Retrying every few seconds.');
    expect(screen.getByRole('status').textContent).not.toContain('Thawing (42%)');

    rerender(
      <ThawOverlay member={{ state: 'filling', size: 1000, bytes_ready: 0 }} />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Thawing from your freezer. Retrying every few seconds.');
  });
});

describe('VodTheater performance, PiP reset, pre-warming, subtitles, bookmarks, cinema mode', () => {
  it('causes 0 VodTheater re-renders on same-chapter timeupdate ticks and updates ChapterBar fill imperatively', async () => {
    const members = makeMembers();
    serveTheater(members);
    const onRender = vi.fn();

    render(
      <Profiler id="theater" onRender={onRender}>
        <VodTheater
          item={makeItem()}
          catalog={null}
          describe={() => ({ title: 'Festival 2026', detail: '', wide: '', portrait: '', synopsis: '' })}
          ticket={vi.fn().mockResolvedValue(BASE)}
          cacheItems={[]}
          onReloadCache={vi.fn().mockResolvedValue({ items: [] })}
          initialAutoStart
          onSelectFile={vi.fn()}
          onShare={vi.fn()}
          onClose={vi.fn()}
        />
      </Profiler>,
    );

    const video = await screen.findByTestId('fridge-video');
    Object.defineProperty(video, 'duration', { value: 1000, configurable: true });
    fireEvent.loadedMetadata(video);
    await screen.findByTestId('chapter-bar');

    // Wait for initial async settles
    await act(async () => { await Promise.resolve(); });
    onRender.mockClear();

    // Fire 20 timeupdates within chapter 0 (0..99s)
    for (let t = 1; t <= 20; t += 1) {
      video.currentTime = t;
      fireEvent.timeUpdate(video);
    }

    expect(onRender).toHaveBeenCalledTimes(0);
    expect(screen.getByRole('slider', { name: 'Chapter timeline' })).toHaveAttribute('aria-valuenow', '20');

    // Crossing into chapter 1 triggers exactly 1 state update
    video.currentTime = 120;
    fireEvent.timeUpdate(video);
    expect(onRender).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /Early Track/ })).toHaveAttribute('aria-current', 'true');
  });

  it('resets stale PiP button to hidden immediately when switching to another video', async () => {
    Object.defineProperty(document, 'pictureInPictureEnabled', { value: true, configurable: true });
    const members = makeMembers();
    serveTheater(members);

    renderTheater({ initialAutoStart: true });
    const video = await screen.findByTestId('fridge-video');
    video.requestPictureInPicture = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(video, 'duration', { value: 1000, configurable: true });
    fireEvent.loadedMetadata(video);

    expect(screen.getByRole('button', { name: 'Picture in picture' })).toBeInTheDocument();

    // Switch to cold episode 2 — PiP button must clear immediately
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Picture in picture' })).toBeNull();
    });
  });

  it('pre-warms the next cold video once at >= 80% playback and never while idle', async () => {
    const members = makeMembers();
    const warmCalls = [];
    serveTheater(members, makeManifest(), {
      '/fridge/library/LIB1/warm': (opts) => {
        warmCalls.push(opts.body.paths);
        return { items: opts.body.paths.map((p) => ({ path: p, state: 'queued' })) };
      },
    });

    renderTheater({ initialAutoStart: false });
    await screen.findByRole('button', { name: 'Play' });
    expect(warmCalls).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    const video = await screen.findByTestId('fridge-video');
    Object.defineProperty(video, 'duration', { value: 1000, configurable: true });
    fireEvent.loadedMetadata(video);

    // Below 80%: should not pre-warm
    video.currentTime = 750;
    fireEvent.timeUpdate(video);
    expect(warmCalls).toEqual([]);

    // At 80%: pre-warms ep2.mp4 exactly once
    video.currentTime = 800;
    fireEvent.timeUpdate(video);
    await waitFor(() => expect(warmCalls).toEqual([['ep2.mp4']]));

    // Subsequent updates above 80% do not re-trigger warm
    video.currentTime = 900;
    fireEvent.timeUpdate(video);
    video.currentTime = 950;
    fireEvent.timeUpdate(video);
    expect(warmCalls).toHaveLength(1);
  });

  it('loads native VTT subtitles via sidecar only when playing, without crossOrigin="anonymous"', async () => {
    const members = makeMembers();
    const sidecarCalls = [];
    serveTheater(members, makeManifest(), {
      '/fridge/library/LIB1/sidecar?path=ep1.en.vtt': () => {
        sidecarCalls.push('ep1.en.vtt');
        return { path: 'ep1.en.vtt', text: 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello festival!\n' };
      },
    });

    renderTheater({ initialAutoStart: false });
    await screen.findByRole('button', { name: 'Play' });
    expect(sidecarCalls).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    const video = await screen.findByTestId('fridge-video');
    expect(video).not.toHaveAttribute('crossorigin');
    expect(video.querySelector('track')).toBeNull();

    const addedTracks = [];
    video.addTextTrack = vi.fn((kind, label, lang) => {
      const cues = [];
      const track = { kind, label, language: lang, mode: 'disabled', cues, addCue: (c) => cues.push(c) };
      addedTracks.push(track);
      return track;
    });

    const ccToggle = screen.getByRole('button', { name: 'Subtitles' });
    fireEvent.click(ccToggle);

    await waitFor(() => expect(sidecarCalls).toEqual(['ep1.en.vtt']));
    await waitFor(() => expect(addedTracks).toHaveLength(1));
    expect(addedTracks[0].mode).toBe('showing');
    expect(addedTracks[0].cues).toHaveLength(1);
    expect(addedTracks[0].cues[0].text).toBe('Hello festival!');
    expect(video).not.toHaveAttribute('crossorigin');

    // Toggle off
    fireEvent.click(ccToggle);
    expect(addedTracks[0].mode).toBe('disabled');
  });

  it('saves, renames, copies, and removes timestamped bookmarks in the Moments tab', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const members = makeMembers();
    serveTheater(members);

    renderTheater({ initialAutoStart: true });
    const video = await screen.findByTestId('fridge-video');
    Object.defineProperty(video, 'duration', { value: 1000, configurable: true });
    fireEvent.loadedMetadata(video);
    video.currentTime = 125;
    fireEvent.timeUpdate(video);

    fireEvent.click(screen.getByRole('button', { name: 'Save moment' }));

    const momentsTab = await screen.findByRole('tab', { name: /Moments \(1\)/ });
    fireEvent.click(momentsTab);

    const panel = screen.getByRole('tabpanel');
    expect(within(panel).getByText('Early Track')).toBeInTheDocument();

    // Rename inline with Enter
    fireEvent.click(within(panel).getByRole('button', { name: 'Rename Early Track' }));
    const input = within(panel).getByLabelText('Bookmark label');
    fireEvent.change(input, { target: { value: 'Drop highlight' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await within(panel).findByText('Drop highlight')).toBeInTheDocument();

    // Copy shareable link
    fireEvent.click(within(panel).getByRole('button', { name: 'Copy link for Drop highlight' }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(writeText.mock.calls[0][0]).toContain('/fridge?library=LIB1&file=ep1.mp4&t=125');

    // Delete
    fireEvent.click(within(panel).getByRole('button', { name: 'Delete Drop highlight' }));
    await waitFor(() => expect(screen.queryByRole('tab', { name: /Moments/ })).toBeNull());
  });

  it('toggles cinema mode via T shortcut and shows fleeting PlayerHud pill', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const members = makeMembers();
    serveTheater(members);

    renderTheater({ initialAutoStart: true });
    await screen.findByTestId('fridge-video');

    const section = screen.getByRole('heading', { name: 'Festival 2026' }).closest('section');
    expect(section).toHaveAttribute('data-wide', 'false');

    fireEvent.keyDown(window, { key: 't' });
    expect(section).toHaveAttribute('data-wide', 'true');
    expect(screen.getByTestId('player-hud')).toHaveTextContent('Cinema mode');

    await act(() => vi.advanceTimersByTimeAsync(1200));
    expect(screen.queryByTestId('player-hud')).toBeNull();
  });

  it('seeds immediately from initialMeta without showing a pending skeleton stage', async () => {
    const members = makeMembers();
    const manifest = makeManifest();
    let resolveMembers;
    serveTheater(members, manifest, {
      '/fridge/library/LIB1/members': () => new Promise((resolve) => { resolveMembers = resolve; }),
    });

    renderTheater({
      initialMeta: { members, manifest, posterUrl: `${BASE}poster.jpg` },
    });

    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
    expect(document.querySelector('.fridge-stage--pending')).toBeNull();
    await act(async () => {
      resolveMembers?.({ members, next: null });
      await Promise.resolve();
    });
  });
});

describe('UpNextOverlay', () => {
  it('counts down 8s, pauses when tab hidden, cancels on Escape, and auto-advances when not cancelled', async () => {
    vi.useFakeTimers();
    const onPlayNext = vi.fn();
    const onReplay = vi.fn();
    const onCancel = vi.fn();

    const { rerender } = render(
      <UpNextOverlay
        nextVideo={{ path: 'ep2.mp4', state: 'hot', size: 1000, bytes_ready: 1000 }}
        nextVideoTitle="Episode 2"
        autoplay
        onPlayNext={onPlayNext}
        onReplay={onReplay}
        onCancel={onCancel}
      />,
    );

    expect(screen.getByText('Up next in 8s')).toBeInTheDocument();
    expect(screen.getByText('Ready')).toBeInTheDocument();

    // Pause while hidden
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(screen.getByText('Up next in 8s')).toBeInTheDocument();
    expect(onPlayNext).not.toHaveBeenCalled();

    // Resume when visible and cancel with Escape
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(screen.getByText('Up next in 6s')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(10_000); });
    expect(onPlayNext).not.toHaveBeenCalled();

    // Fresh episode counts all the way down to auto-advance
    rerender(
      <UpNextOverlay
        nextVideo={{ path: 'ep3.mp4', state: 'cold', size: 1000, bytes_ready: 0 }}
        nextVideoTitle="Episode 3"
        autoplay
        onPlayNext={onPlayNext}
        onReplay={onReplay}
      />,
    );
    expect(screen.getByText('Cold')).toBeInTheDocument();
    await act(async () => { vi.advanceTimersByTime(8200); });
    expect(onPlayNext).toHaveBeenCalledTimes(1);
  });
});

describe('ChapterBar', () => {
  it('renders a slider with no chapter-named buttons, hover tooltip, bookmark pins, and Prev/Next controls', () => {
    const chapters = [
      { time: 0, title: 'Intro' },
      { time: 100, title: 'Early Track' },
      { time: 400, title: 'Finale' },
    ];
    const timeBusRef = { current: { time: 150, listeners: new Set() } };
    const onSeek = vi.fn();
    const onStepChapter = vi.fn();

    render(
      <ChapterBar
        chapters={chapters}
        activeIndex={1}
        duration={600}
        timeBusRef={timeBusRef}
        bookmarks={[{ id: 'b1', t: 250, label: 'Drop' }]}
        onSeek={onSeek}
        onStepChapter={onStepChapter}
      />,
    );

    const slider = screen.getByRole('slider', { name: 'Chapter timeline' });
    expect(slider).toHaveAttribute('aria-valuenow', '150');
    expect(screen.queryByRole('button', { name: /Early Track/ })).toBeNull();
    expect(document.querySelectorAll('.fridge-chapterbar__pin')).toHaveLength(1);

    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, width: 600, height: 12, right: 600, bottom: 12,
    });
    fireEvent.mouseMove(slider, { clientX: 450 });
    expect(document.querySelector('.fridge-chapterbar__tooltip')).toHaveTextContent('7:30');
    expect(document.querySelector('.fridge-chapterbar__tooltip')).toHaveTextContent('Finale');

    fireEvent.click(slider, { clientX: 300 });
    expect(onSeek).toHaveBeenCalledWith(300, 'Early Track');

    fireEvent.click(screen.getByRole('button', { name: 'Previous chapter' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next chapter' }));
    expect(onStepChapter).toHaveBeenNthCalledWith(1, -1);
    expect(onStepChapter).toHaveBeenNthCalledWith(2, 1);
  });
});

describe('ChapterList and VideoList quick-filter & watched toggles', () => {
  it('omits filter input below 10 items and filters at >= 10 items', () => {
    const small = Array.from({ length: 5 }, (_, i) => ({ time: i * 60, title: `Track ${i + 1}` }));
    const { rerender } = render(<ChapterList chapters={small} activeIndex={0} onSelect={vi.fn()} />);
    expect(screen.queryByRole('searchbox', { name: 'Filter chapters' })).toBeNull();

    const large = Array.from({ length: 12 }, (_, i) => ({ time: i * 60, title: `Track ${i + 1}` }));
    rerender(<ChapterList chapters={large} activeIndex={0} onSelect={vi.fn()} />);
    const box = screen.getByRole('searchbox', { name: 'Filter chapters' });
    fireEvent.change(box, { target: { value: 'Track 12' } });
    expect(screen.getAllByRole('button', { name: /Track/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: /Track 12/ })).toBeInTheDocument();
  });

  it('renders sibling watched checkmark button (never nested), progress bar, watched count, and >=10 filter in VideoList', () => {
    saveResume('L1', 'ep1.mp4', 1000, 1000, 1000);
    saveResume('L1', 'ep2.mp4', 300, 600, 2000);
    const videos = Array.from({ length: 10 }, (_, i) => ({
      path: `ep${i + 1}.mp4`,
      size: 1000,
      content_type: 'video/mp4',
      state: 'hot',
    }));
    const onToggleWatched = vi.fn();

    render(
      <VideoList
        libraryId="L1"
        videos={videos}
        manifest={null}
        currentPath="ep2.mp4"
        onSelect={vi.fn()}
        onToggleWatched={onToggleWatched}
      />,
    );

    expect(screen.getByText('1 of 10 watched')).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'Filter videos' })).toBeInTheDocument();

    const markBtn = screen.getByRole('button', { name: 'Mark ep1 unwatched' });
    const playBtn = screen.getByRole('button', { name: 'Play ep1' });
    expect(playBtn.contains(markBtn)).toBe(false);
    expect(markBtn).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(markBtn);
    expect(onToggleWatched).toHaveBeenCalledWith(videos[0], undefined);

    const ep2Row = screen.getByRole('button', { name: 'Play ep2' });
    expect(within(ep2Row).getByText(/5:00 watched/)).toBeInTheDocument();
    expect(ep2Row.querySelector('.fridge-video__progress-fill')).toHaveStyle({ width: '50%' });
  });
});

describe('useMediaSession', () => {
  it('sets metadata, playbackState, action handlers, throttled position state, and cleans up on unmount', () => {
    const handlers = new Map();
    const setPositionState = vi.fn();
    const session = {
      metadata: null,
      playbackState: 'none',
      setActionHandler: vi.fn((name, fn) => { handlers.set(name, fn); }),
      setPositionState,
    };
    const origMediaMetadata = window.MediaMetadata;
    window.MediaMetadata = class MockMediaMetadata {
      constructor(init) { Object.assign(this, init); }
    };
    Object.defineProperty(navigator, 'mediaSession', { value: session, configurable: true });

    const onPlay = vi.fn();
    const onPause = vi.fn();
    const onSeekBy = vi.fn();
    const onSeekTo = vi.fn();
    const onPrevTrack = vi.fn();
    const onNextTrack = vi.fn();
    let api;

    function Probe() {
      api = useMediaSession({
        enabled: true,
        title: 'Episode 1',
        artist: 'Live Archive',
        album: 'Festival 2026',
        artworkUrl: 'https://example.test/poster.jpg',
        playbackState: 'playing',
        duration: 1000,
        playbackRate: 1.25,
        onPlay,
        onPause,
        onSeekBy,
        onSeekTo,
        hasPrevTrack: true,
        hasNextTrack: true,
        onPrevTrack,
        onNextTrack,
      });
      return null;
    }

    try {
      const { unmount } = render(<Probe />);
      expect(session.metadata).toMatchObject({
        title: 'Episode 1',
        artist: 'Live Archive',
        album: 'Festival 2026',
        artwork: [{ src: 'https://example.test/poster.jpg' }],
      });
      expect(session.playbackState).toBe('playing');

      handlers.get('play')();
      handlers.get('pause')();
      handlers.get('seekbackward')({ seekOffset: 15 });
      handlers.get('seekforward')({ seekOffset: 15 });
      handlers.get('seekto')({ seekTime: 240 });
      handlers.get('previoustrack')();
      handlers.get('nexttrack')();

      expect(onPlay).toHaveBeenCalledTimes(1);
      expect(onPause).toHaveBeenCalledTimes(1);
      expect(onSeekBy).toHaveBeenNthCalledWith(1, -15);
      expect(onSeekBy).toHaveBeenNthCalledWith(2, 15);
      expect(onSeekTo).toHaveBeenCalledWith(240);
      expect(onPrevTrack).toHaveBeenCalledTimes(1);
      expect(onNextTrack).toHaveBeenCalledTimes(1);

      api.updatePosition(120, 1000, 1.25);
      api.updatePosition(121, 1000, 1.25); // throttled
      expect(setPositionState).toHaveBeenCalledTimes(1);
      expect(setPositionState).toHaveBeenCalledWith({ duration: 1000, playbackRate: 1.25, position: 120 });

      unmount();
      expect(session.metadata).toBeNull();
      expect(session.playbackState).toBe('none');
      expect(handlers.get('play')).toBeNull();
      expect(handlers.get('nexttrack')).toBeNull();
    } finally {
      window.MediaMetadata = origMediaMetadata;
    }
  });
});

describe('PlayerHud', () => {
  it('auto-hides after 1100ms', async () => {
    vi.useFakeTimers();
    render(<PlayerHud event={{ id: 1, icon: 'forward', label: '+10s' }} />);
    expect(screen.getByTestId('player-hud')).toHaveTextContent('+10s');
    await act(async () => { vi.advanceTimersByTime(1150); });
    expect(screen.queryByTestId('player-hud')).toBeNull();
  });
});

describe('VodPlayer cold start fast-path', () => {
  it('overlaps ticket and warm and enters playing immediately when ready without a 5s retry gate', async () => {
    const members = makeMembers();
    const ticket = vi.fn().mockResolvedValue(BASE);
    let warmStarted = false;
    serveTheater(members, makeManifest(), {
      '/fridge/library/LIB1/members': () => ({
        members: members.map((m) => (m.path === 'ep2.mp4' && warmStarted ? { ...m, state: 'filling', bytes_ready: 256 } : m)),
        next: null,
      }),
      '/fridge/library/LIB1/warm': (opts) => {
        warmStarted = true;
        return { items: opts.body.paths.map((p) => ({ path: p, state: 'queued' })) };
      },
    });

    renderTheater({ initialAutoStart: true, ticket });
    await screen.findByTestId('fridge-video');

    ticket.mockClear();
    let resolveColdTicket;
    ticket.mockImplementationOnce(() => new Promise((resolve) => { resolveColdTicket = resolve; }));

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    // /warm must fire BEFORE the ticket promise even resolves (overlapped!).
    await waitFor(() => expect(warmStarted).toBe(true));
    expect(resolveColdTicket).toBeTypeOf('function');
    await act(async () => { resolveColdTicket(BASE); });

    // Once initial refresh reports ep2 as 'filling', player transitions straight to playing without waiting 5s.
    await waitFor(() => {
      const video = screen.getByTestId('fridge-video');
      expect(video.getAttribute('src')).toContain('ep2.mp4');
    });
  });
});
