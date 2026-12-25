import React from 'react';
import { act, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildHeroSlides,
  collectionStats,
  decadesOf,
  matchesDecade,
  pickSurprise,
  relatedTitles,
} from './vodDiscovery.js';
import {
  HighlightText,
  MAX_RECENT_SEARCHES,
  addRecentSearch,
  clearRecentSearches,
  readRecentSearches,
  removeRecentSearch,
  useRecentSearches,
} from './vodSearchHistory.js';
import {
  THEMES,
  nextFridgeTheme,
  readFridgeTheme,
  saveFridgeTheme,
  useFridgeTheme,
} from './vodTheme.js';
import {
  MAX_WATCHLIST_ENTRIES,
  readWatchlist,
  removeFromWatchlist,
  toggleWatchlist,
  useWatchlist,
  watchlistKeyForLibrary,
  watchlistKeyForTitle,
} from './vodWatchlist.js';

vi.mock('../../api.js', () => ({ getUrl: () => 'https://api.example.test' }));

beforeEach(() => {
  window.localStorage.clear();
  delete document.body.dataset.fridgeTheme;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('buildHeroSlides', () => {
  const itemA = { library_id: 'LIB_A', label: 'set-a', entry: 'a.mp4' };
  const itemB = { library_id: 'LIB_B', label: 'set-b', entry: 'b.mp4' };
  const itemC = { library_id: 'LIB_C', label: 'set-c', entry: 'c.mp4' };
  const videoMember = (path) => ({ path, content_type: 'video/mp4', state: 'hot' });
  const artwork = {
    status: 'ready',
    poster: (p) => ({ url: p ? `https://cdn.test/${p}` : '', pending: false }),
  };

  it('prioritizes unfinished[0] as slide 0 and waits if its meta is pending', () => {
    const unfinished = [{ libraryId: 'LIB_A', path: 'a.mp4', t: 120, d: 600, at: 500, done: false }];
    expect(buildHeroSlides({ items: [itemA], unfinished, newest: [itemA], vodMeta: {} })).toEqual({
      pending: true,
      slides: [],
    });

    const result = buildHeroSlides({
      items: [itemA, itemB],
      unfinished,
      newest: [itemA, itemB],
      vodMeta: {
        LIB_A: { members: [videoMember('a.mp4')], manifest: null, posterPath: 'p.jpg', posterUrl: 'https://img/a.jpg' },
        LIB_B: { members: [videoMember('b.mp4')], manifest: null, posterPath: 'p.jpg', posterUrl: 'https://img/b.jpg' },
      },
      artwork,
    });
    expect(result.pending).toBe(false);
    expect(result.slides).toHaveLength(2);
    expect(result.slides[0]).toMatchObject({
      kind: 'resume',
      item: itemA,
      path: 'a.mp4',
      watchlistId: 'library-LIB_A',
    });
    expect(result.slides[1]).toMatchObject({ kind: 'vod', item: itemB, path: 'b.mp4' });
  });

  it('falls back to wide VOD, then portrait VOD, and appends distinct-rail catalog titles preferring playable', () => {
    const detailsMap = {
      LIB_A: { posterPath: 'posters/a.jpg', wide: false, rail: 'live' },
      LIB_B: { posterPath: 'posters/b.jpg', wide: true, rail: 'live' },
    };
    const vodMeta = {
      LIB_A: { members: [videoMember('a.mp4')], manifest: null, posterPath: null, posterUrl: null },
      LIB_B: { members: [videoMember('b.mp4')], manifest: null, posterPath: null, posterUrl: null },
      LIB_C: { members: [videoMember('c.mp4')], manifest: null, posterPath: null, posterUrl: null },
    };
    const catalog = {
      rails: [
        {
          id: 'live',
          titles: [{ slug: 'live-dup', title: 'Live Dup', posterPath: 'posters/dup.jpg', playable: { item: itemA } }],
        },
        {
          id: 'ghibli',
          titles: [
            { slug: 'ghibli-drive', title: 'Drive Only', posterPath: 'posters/g1.jpg', playable: null },
            { slug: 'ghibli-play', title: 'Spirited Away', posterPath: 'posters/g2.jpg', playable: { item: itemA } },
          ],
        },
        {
          id: 'pixar',
          titles: [{ slug: 'pixar-cars', title: 'Cars', posterPath: 'posters/cars.jpg', playable: null }],
        },
      ],
    };

    const result = buildHeroSlides({
      items: [itemA, itemB, itemC],
      unfinished: [],
      newest: [itemA, itemB, itemC],
      vodMeta,
      detailsOf: (item) => detailsMap[item.library_id] || null,
      artwork,
      catalog,
      maxSlides: 4,
    });
    expect(result.pending).toBe(false);
    expect(result.slides.map((s) => s.key)).toEqual([
      'vod:LIB_B:b.mp4',
      'vod:LIB_A:a.mp4',
      'title:ghibli-play',
      'title:pixar-cars',
    ]);
    expect(result.slides[2]).toMatchObject({ kind: 'title', watchlistId: 'ghibli-play' });
  });
});

describe('relatedTitles, pickSurprise, decades, and collectionStats', () => {
  const titles = [
    { slug: 'toy-1', title: 'Toy Story', type: 'movie', rail: 'pixar', genres: ['Pixar & Disney', 'Family'], year: 1995, playable: true },
    { slug: 'toy-2', title: 'Toy Story 2', type: 'movie', rail: 'pixar', genres: ['Pixar & Disney', 'Family'], year: 1999, playable: true },
    { slug: 'cars', title: 'Cars', type: 'movie', rail: 'pixar', genres: ['Pixar & Disney'], year: 2006, playable: false },
    { slug: 'totoro', title: 'My Neighbor Totoro', type: 'movie', rail: 'ghibli', genres: ['Studio Ghibli', 'Family'], year: 1988, playable: true },
    { slug: 'classic-1', title: 'Seven Samurai', type: 'movie', rail: 'classics', genres: ['Action'], year: 1954, playable: false },
    { slug: 'modern-show', title: 'Bluey', type: 'show', rail: 'kids', genres: ['Kids & Family'], year: 2021, playable: true },
  ];

  it('ranks related titles by franchise, rail, studio genre, genre, type, playable, and era', () => {
    const related = relatedTitles(titles[0], titles, 4);
    expect(related.map((t) => t.slug)).toEqual(['toy-2', 'cars', 'totoro']);
    expect(related.some((t) => t.slug === 'classic-1')).toBe(false);
  });

  it('picks a deterministic surprise avoiding excludeKey when pool has alternatives', () => {
    expect(pickSurprise([], null)).toBeNull();
    expect(pickSurprise([titles[0]], 'toy-1', () => 0)).toBe(titles[0]);
    expect(pickSurprise([titles[0], titles[1]], 'toy-1', () => 0)).toBe(titles[1]);
  });

  it('computes decades present and matches years accurately', () => {
    expect(decadesOf(titles)).toEqual([
      { id: '2020s', label: '2020s' },
      { id: '2000s', label: '2000s' },
      { id: '1990s', label: '1990s' },
      { id: '1980s', label: '1980s' },
      { id: 'classic', label: 'Classic (<1980)' },
    ]);
    expect(matchesDecade(titles[4], 'classic')).toBe(true);
    expect(matchesDecade(titles[0], '1990s')).toBe(true);
    expect(matchesDecade({ year: null }, '1990s')).toBe(false);
  });

  it('computes collection stats cleanly', () => {
    expect(collectionStats([])).toEqual({ count: 0, yearRange: '', playableCount: 0 });
    expect(collectionStats([titles[0]])).toEqual({ count: 1, yearRange: '1995', playableCount: 1 });
    expect(collectionStats(titles)).toEqual({ count: 6, yearRange: '1954–2021', playableCount: 4 });
  });
});

describe('vodWatchlist, vodSearchHistory, and vodTheme', () => {
  it('manages watchlist entries, caps at 500, and syncs via hook', () => {
    expect(watchlistKeyForLibrary('L1')).toBe('library-L1');
    expect(watchlistKeyForTitle({ slug: 'movie-cars' })).toBe('movie-cars');

    const { result, unmount } = renderHook(() => useWatchlist());
    expect(result.current.ids).toEqual([]);

    act(() => {
      expect(result.current.toggle('movie-cars', 100).added).toBe(true);
      expect(result.current.toggle('library-L1', 200).added).toBe(true);
    });
    expect(result.current.ids).toEqual(['library-L1', 'movie-cars']);
    expect(result.current.set.has('movie-cars')).toBe(true);

    act(() => {
      removeFromWatchlist('movie-cars');
    });
    expect(result.current.ids).toEqual(['library-L1']);
    expect(readWatchlist()).toHaveLength(1);
    unmount();

    for (let i = 0; i < MAX_WATCHLIST_ENTRIES + 5; i += 1) {
      toggleWatchlist(`item-${i}`, 1000 + i);
    }
    expect(readWatchlist()).toHaveLength(MAX_WATCHLIST_ENTRIES);
  });

  it('tracks recent searches and highlights matched words without HTML injection', () => {
    const { result } = renderHook(() => useRecentSearches());
    act(() => {
      for (let i = 0; i < MAX_RECENT_SEARCHES + 3; i += 1) addRecentSearch(`query ${i}`);
    });
    expect(result.current.recent).toHaveLength(MAX_RECENT_SEARCHES);
    expect(result.current.recent[0]).toBe(`query ${MAX_RECENT_SEARCHES + 2}`);

    act(() => {
      addRecentSearch('QUERY 10');
    });
    expect(readRecentSearches()[0]).toBe('QUERY 10');

    act(() => {
      removeRecentSearch('query 10');
    });
    expect(readRecentSearches().includes('QUERY 10')).toBe(false);

    act(() => {
      clearRecentSearches();
    });
    expect(readRecentSearches()).toEqual([]);

    const { container } = render(
      React.createElement(HighlightText, { text: 'Pokémon <script>alert(1)</script>', words: ['pokemon', 'script'] }),
    );
    const marks = [...container.querySelectorAll('mark.fridge-mark')].map((el) => el.textContent);
    expect(marks).toEqual(['Pokémon', 'script', 'script']);
    expect(container.querySelector('script')).toBeNull();
  });

  it('cycles theme and syncs document.body.dataset.fridgeTheme with unmount cleanup', () => {
    expect(THEMES).toEqual(['system', 'dark', 'light']);
    expect(nextFridgeTheme('system')).toBe('dark');
    expect(nextFridgeTheme('dark')).toBe('light');
    expect(nextFridgeTheme('light')).toBe('system');

    saveFridgeTheme('dark');
    expect(readFridgeTheme()).toBe('dark');

    const { result, unmount } = renderHook(() => useFridgeTheme());
    expect(document.body.dataset.fridgeTheme).toBe('dark');

    act(() => result.current.cycleTheme());
    expect(result.current.theme).toBe('light');
    expect(document.body.dataset.fridgeTheme).toBe('light');

    act(() => result.current.cycleTheme());
    expect(result.current.theme).toBe('system');
    expect(document.body.dataset.fridgeTheme).toBeUndefined();

    act(() => result.current.setTheme('dark'));
    expect(document.body.dataset.fridgeTheme).toBe('dark');
    unmount();
    expect(document.body.dataset.fridgeTheme).toBeUndefined();
  });
});
