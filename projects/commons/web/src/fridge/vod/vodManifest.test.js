import { describe, expect, it } from 'vitest';
import {
  MAX_CHAPTERS,
  MAX_TAGS,
  parseVodManifest,
  parseVttChapters,
  resolveChaptersForVideo,
  resolvePosterPath,
  resolveVideoOrder,
  resolveVttPath,
} from './vodManifest.js';

const MEMBERS = [
  { path: 'set.mp4', size: 1000, content_type: 'video/mp4' },
  { path: 'poster.jpg', size: 100, content_type: 'image/jpeg' },
  { path: 'alt.webp', size: 100, content_type: 'image/webp' },
  { path: 'notes.pdf', size: 100, content_type: 'application/pdf' },
  { path: 'chapters.vtt', size: 100, content_type: 'text/vtt' },
];

describe('parseVodManifest', () => {
  it('validates a complete manifest and copies only known fields', () => {
    const raw = JSON.stringify({
      version: 1,
      title: 'OMG TBA\u202e',
      subtitle: 'Skrillex x Four Tet x Fred again..',
      event: 'Coachella 2023',
      venue: 'Main Stage',
      recorded_at: '2023-04-23',
      duration_s: 5432,
      poster: 'poster.jpg',
      tags: ['live set', 'coachella'],
      extra_ignored: 'nope',
      chapters: [
        { time: 210, title: 'Baby Again..', artist: 'Fred again..' },
        { time: 0, title: 'Rumble (Intro)' },
      ],
      videos: [{ path: 'set.mp4', title: 'Full Set', duration_s: 5432, poster: 'alt.webp' }],
    });
    const vod = parseVodManifest(raw, MEMBERS);
    expect(vod).toEqual({
      version: 1,
      title: 'OMG TBA',
      subtitle: 'Skrillex x Four Tet x Fred again..',
      event: 'Coachella 2023',
      venue: 'Main Stage',
      recorded_at: '2023-04-23',
      duration_s: 5432,
      poster: 'poster.jpg',
      tags: ['live set', 'coachella'],
      chapters: [
        { time: 0, title: 'Rumble (Intro)' },
        { time: 210, title: 'Baby Again..', artist: 'Fred again..' },
      ],
      videos: [{ path: 'set.mp4', title: 'Full Set', duration_s: 5432, poster: 'alt.webp' }],
    });
    expect(vod.extra_ignored).toBeUndefined();
  });

  it('rejects wrong version, bad root, or missing title', () => {
    expect(parseVodManifest('[]', MEMBERS)).toBeNull();
    expect(parseVodManifest('{"version":2,"title":"X"}', MEMBERS)).toBeNull();
    expect(parseVodManifest('{"version":1,"title":"   "}', MEMBERS)).toBeNull();
    expect(parseVodManifest('not json', MEMBERS)).toBeNull();
  });

  it('drops oversized arrays, bad times, duplicate times, non-member posters, and ../ paths', () => {
    const raw = JSON.stringify({
      version: 1,
      title: '<img src=x onerror=alert(1)>',
      recorded_at: '2023-02-30',
      duration_s: 100,
      poster: '../poster.jpg',
      tags: Array.from({ length: MAX_TAGS + 1 }, (_, i) => `t${i}`),
      chapters: [
        { time: -5, title: 'Negative' },
        { time: 100, title: 'At end' },
        { time: 10, title: 'First' },
        { time: 10, title: 'Duplicate' },
        { time: 20, title: 'Second' },
      ],
      videos: [
        { path: '../set.mp4', title: 'Escape' },
        { path: 'notes.pdf', title: 'Not video' },
        { path: 'set.mp4', title: 'Valid' },
        { path: 'set.mp4', title: 'Dup' },
      ],
    });
    const vod = parseVodManifest(raw, MEMBERS);
    expect(vod.title).toBe('<img src=x onerror=alert(1)>');
    expect(vod.recorded_at).toBeNull();
    expect(vod.poster).toBeNull();
    expect(vod.tags).toEqual([]);
    expect(vod.chapters).toEqual([
      { time: 10, title: 'First' },
      { time: 20, title: 'Second' },
    ]);
    expect(vod.videos).toEqual([{ path: 'set.mp4', title: 'Valid' }]);

    const tooManyChapters = JSON.stringify({
      version: 1,
      title: 'Many',
      chapters: Array.from({ length: MAX_CHAPTERS + 1 }, (_, i) => ({ time: i, title: `C${i}` })),
    });
    expect(parseVodManifest(tooManyChapters, MEMBERS).chapters).toEqual([]);
  });

  it('handles __proto__ keys safely and drops poster not in members', () => {
    const raw = '{"version":1,"title":"Safe","__proto__":{"polluted":true},"poster":"missing.jpg"}';
    const vod = parseVodManifest(raw, MEMBERS);
    expect(vod.title).toBe('Safe');
    expect(vod.poster).toBeNull();
    expect(({}).polluted).toBeUndefined();
  });
});

describe('parseVttChapters and resolution', () => {
  it('parses HH:MM:SS.mmm and MM:SS.mmm cues, strips tags, and sorts', () => {
    const vtt = [
      'WEBVTT',
      '',
      '01:02:03.500 --> 01:05:00.000',
      '<b>Late Track</b>',
      'Second line ignored',
      '',
      '00:30.000 --> 02:00.000',
      'Intro',
      '',
      '00:30.000 --> 03:00.000',
      'Duplicate time',
    ].join('\n');
    expect(parseVttChapters(vtt)).toEqual([
      { time: 30, title: 'Intro' },
      { time: 3723, title: 'Late Track' },
    ]);
  });

  it('resolves posters, vtt paths, video order, and chapter fallback', () => {
    const epMembers = [
      { path: 'ep10.mp4', content_type: 'video/mp4' },
      { path: 'ep2.mp4', content_type: 'video/mp4' },
      { path: 'ep2.webp', content_type: 'image/webp' },
      { path: 'ep2.chapters.vtt', content_type: 'text/vtt' },
      { path: 'cover.png', content_type: 'image/png' },
    ];
    expect(resolveVideoOrder(epMembers.filter((m) => m.content_type === 'video/mp4')).map((m) => m.path))
      .toEqual(['ep2.mp4', 'ep10.mp4']);
    expect(resolvePosterPath(epMembers, null, 'ep2.mp4')).toBe('ep2.webp');
    expect(resolvePosterPath(epMembers, null, 'ep10.mp4')).toBe('cover.png');
    expect(resolveVttPath(epMembers, 'ep2.mp4', 2)).toBe('ep2.chapters.vtt');
    expect(resolveVttPath(MEMBERS, 'set.mp4', 1)).toBe('chapters.vtt');
    expect(resolveChaptersForVideo(null, 'set.mp4', [{ time: 0, title: 'VTT' }])).toEqual([{ time: 0, title: 'VTT' }]);
  });
});
