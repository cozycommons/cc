import { describe, expect, it, vi } from 'vitest';
import { hasNonVideoContent, parseVodManifest, validateSubtitles } from './vodManifest.js';
import {
  attachSubtitleTrack,
  parseVttSubtitles,
  resolveSubtitleTracks,
  syncSubtitleModes,
} from './vodSubtitles.js';

describe('validateSubtitles & parseVodManifest subtitles', () => {
  const members = [
    { path: 'movie.mp4', content_type: 'video/mp4' },
    { path: 'movie.en.vtt', content_type: 'text/vtt' },
    { path: 'movie.zh-Hant.vtt', content_type: 'text/vtt' },
    { path: 'catalog.json', content_type: 'application/json' },
    { path: 'notes.txt', content_type: 'text/plain' },
  ];
  const memberMap = new Map(members.map((m) => [m.path, m]));

  it('validates up to 16 safe member .vtt subtitle entries', () => {
    const valid = validateSubtitles([
      { path: 'movie.en.vtt', label: 'English (SDH)', lang: 'en-US', default: true },
      { path: 'movie.en.vtt', label: 'Duplicate' },
      { path: '../evil.vtt', label: 'Escape' },
      { path: 'missing.vtt', label: 'Missing' },
      { path: 'notes.txt', label: 'Not VTT' },
      { path: 'movie.zh-Hant.vtt', lang: 'zh-Hant' },
    ], memberMap);

    expect(valid).toEqual([
      { path: 'movie.en.vtt', label: 'English (SDH)', lang: 'en-us', default: true },
      { path: 'movie.zh-Hant.vtt', lang: 'zh-hant' },
    ]);
  });

  it('attaches subtitles in parseVodManifest only when present and skips catalog.json in hasNonVideoContent', () => {
    const withSubs = parseVodManifest(JSON.stringify({
      version: 1,
      title: 'Test Film',
      subtitles: [{ path: 'movie.en.vtt', label: 'English', lang: 'en', default: true }],
      videos: [{ path: 'movie.mp4', subtitles: [{ path: 'movie.zh-Hant.vtt', lang: 'zh-Hant' }] }],
    }), members);
    expect(withSubs.subtitles).toEqual([{ path: 'movie.en.vtt', label: 'English', lang: 'en', default: true }]);
    expect(withSubs.videos[0].subtitles).toEqual([{ path: 'movie.zh-Hant.vtt', lang: 'zh-hant' }]);

    const withoutSubs = parseVodManifest(JSON.stringify({ version: 1, title: 'Plain Film' }), members);
    expect('subtitles' in withoutSubs).toBe(false);

    expect(hasNonVideoContent(members.filter((m) => m.path !== 'notes.txt'), withSubs)).toBe(false);
    expect(hasNonVideoContent(members, withSubs)).toBe(true);
  });
});

describe('vodSubtitles', () => {
  it('resolves manifest subtitles and auto-discovers sidecar .vtt files while ignoring chapters.vtt', () => {
    const members = [
      { path: 'ep01.mp4', content_type: 'video/mp4' },
      { path: 'ep02.mp4', content_type: 'video/mp4' },
      { path: 'ep01.en.vtt', content_type: 'text/vtt' },
      { path: 'ep01.ja.vtt', content_type: 'text/vtt' },
      { path: 'ep01.chapters.vtt', content_type: 'text/vtt' },
      { path: 'ep02.en.vtt', content_type: 'text/vtt' },
      { path: 'chapters.vtt', content_type: 'text/vtt' },
    ];
    const manifest = {
      videos: [{ path: 'ep01.mp4', subtitles: [{ path: 'ep01.en.vtt', label: 'English CC', lang: 'en', default: true }] }],
    };

    const tracks = resolveSubtitleTracks(members, manifest, 'ep01.mp4', 2);
    expect(tracks).toEqual([
      { path: 'ep01.en.vtt', label: 'English CC', lang: 'en', default: true },
      { path: 'ep01.ja.vtt', label: 'Japanese', lang: 'ja', default: false },
    ]);
  });

  it('parses WebVTT cues, strips tags, decodes entities, and skips NOTE/STYLE blocks', () => {
    const vtt = [
      '\uFEFFWEBVTT',
      '',
      'NOTE this is a comment',
      '00:01.000 --> 00:02.000',
      'ignored comment line',
      '',
      'STYLE',
      '::cue { color: yellow; }',
      '',
      '1',
      '00:01.500 --> 00:04.250 align:center',
      '<i>Hello</i> &amp; welcome',
      'Line two &lt;ok&gt;',
      '',
      '01:00:00.000 --> 01:00:05.000',
      'One hour in',
      '',
      '00:10.000 --> 00:05.000',
      'Backwards cue dropped',
    ].join('\n');

    expect(parseVttSubtitles(vtt)).toEqual([
      { start: 1.5, end: 4.25, text: 'Hello & welcome\nLine two <ok>' },
      { start: 3600, end: 3605, text: 'One hour in' },
    ]);
  });

  it('deduplicates attached tracks across StrictMode double-mounts and syncs active mode', () => {
    const createdTracks = [];
    const videoEl = {
      addTextTrack: vi.fn((kind, label, lang) => {
        const track = {
          kind,
          label,
          lang,
          mode: 'disabled',
          cues: [],
          addCue(cue) {
            this.cues.push(cue);
          },
        };
        createdTracks.push(track);
        return track;
      }),
    };

    const cues = [{ start: 1, end: 3, text: 'Hi' }];
    const t1 = attachSubtitleTrack(videoEl, { path: 'a.en.vtt', label: 'English', lang: 'en' }, cues, true);
    const t1Again = attachSubtitleTrack(videoEl, { path: 'a.en.vtt', label: 'English', lang: 'en' }, cues, false);
    const t2 = attachSubtitleTrack(videoEl, { path: 'a.ja.vtt', label: 'Japanese', lang: 'ja' }, cues, false);

    expect(videoEl.addTextTrack).toHaveBeenCalledTimes(2);
    expect(t1Again).toBe(t1);
    expect(t1.cues).toHaveLength(1);
    expect(t1.mode).toBe('disabled');

    syncSubtitleModes(videoEl, 'a.ja.vtt');
    expect(t1.mode).toBe('disabled');
    expect(t2.mode).toBe('showing');

    syncSubtitleModes(videoEl, '');
    expect(t1.mode).toBe('disabled');
    expect(t2.mode).toBe('disabled');
  });
});
