// @vitest-environment node
import { expect, it, vi } from 'vitest';
import {
  compareNatural,
  contentBase,
  displayTitle,
  downloadUrl,
  formatBytes,
  formatTime,
  isAppOwnedLibrary,
  libraryTitle,
  mediaKind,
  memberUrl,
  servedOnApiOrigin,
  videoTitle,
} from './fridgeContent.js';

vi.mock('../api.js', () => ({ getUrl: () => 'https://api.example.test' }));

const BASE = 'https://content.example.test/fridge/c/abc-_DEF=/';

it.each([
  ['lesson 1.mp4', `${BASE}lesson%201.mp4`],
  ['a/b?c#d.mp4', `${BASE}a/b%3Fc%23d.mp4`],
  ['dir\\..\\x', `${BASE}dir%5C..%5Cx`],
  ['', BASE],
])('encodes member path %s inside the ticket', (path, url) => expect(memberUrl(BASE, path)).toBe(url));

it.each(['../x', 'a/../../b', './a', 'a//b', '/abs', '%2e%2e/x', '.%2E/x', 'a/'])('refuses path %s', (path) => {
  expect(memberUrl(BASE, path)).toBeNull();
  expect(downloadUrl(BASE, path)).toBeNull();
});

it('builds download URLs with ?download=1', () => {
  expect(downloadUrl(BASE, 'sets/coachella 2023.mp4')).toBe(`${BASE}sets/coachella%202023.mp4?download=1`);
});

it.each([
  'javascript:alert(1)//fridge/c/abc/',
  'https://content.example.test/elsewhere/',
  'https://content.example.test/fridge/c/abc/?x=1',
  'https://user@content.example.test/fridge/c/abc/',
  'https://content.example.test/fridge/c/../',
  'not a url',
])('refuses base %s', (value) => expect(contentBase(value)).toBeNull());

it('detects tickets served on the API origin', () => {
  expect(servedOnApiOrigin('https://api.example.test/fridge/c/t/', 'https://api.example.test')).toBe(true);
  expect(servedOnApiOrigin(BASE, 'https://api.example.test')).toBe(false);
});

it('classifies the types the API origin serves inline', () => {
  expect(['video/mp4', 'audio/ogg; codecs=opus', 'image/webp', 'image/svg+xml', 'application/pdf', 'text/html'].map(mediaKind))
    .toEqual(['video', 'audio', 'image', 'file', 'pdf', 'file']);
  expect(formatBytes(1536)).toBe('1.5 KB');
});

it.each([
  ['sprout-canto-mando-foundations', 'Sprout Foundations'],
  ['sprout-canto-mando-daily-life', 'Sprout Daily Life'],
  ['sprout-pdfs', 'sprout-pdfs'],
  ['canto-101', 'canto-101'],
])('titles library %s as %s', (label, title) => expect(libraryTitle(label)).toBe(title));

it('computes display titles, clean video titles, times, natural sort, and app ownership', () => {
  expect(displayTitle({ label: 'bleach-kai-2022' }, { title: 'Bleach Kai' })).toBe('Bleach Kai');
  expect(displayTitle({ label: 'bleach-kai-2022' }, null)).toBe('Bleach Kai 2022');
  expect(displayTitle({ label: 'sprout-canto-mando-foundations' }, null)).toBe('Sprout Foundations');
  expect(displayTitle({ label: '<img src=x>' }, null)).toBe('<img src=x>');

  expect(videoTitle('sets/[SubGroup] Episode_02 [1080p x265] [A1B2C3D4].mkv')).toBe('Episode 02');
  expect(videoTitle('coachella.2023.omg.tba.mp4')).toBe('coachella 2023 omg tba');
  expect(videoTitle('[1080p].mp4')).toBe('[1080p].mp4');

  expect(formatTime(0)).toBe('0:00');
  expect(formatTime(2530)).toBe('42:10');
  expect(formatTime(5525)).toBe('1:32:05');

  expect(['ep10.mp4', 'ep2.mp4', 'ep1.mp4'].sort(compareNatural)).toEqual(['ep1.mp4', 'ep2.mp4', 'ep10.mp4']);
  expect(isAppOwnedLibrary({ label: 'x', app: 'sprout' })).toBe(true);
  expect(isAppOwnedLibrary({ label: 'sprout-canto-mando-foundations', app: null })).toBe(true);
  expect(isAppOwnedLibrary({ label: 'coachella-2023', app: null })).toBe(false);
});
