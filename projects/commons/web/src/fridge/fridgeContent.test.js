import { expect, it, vi } from 'vitest';
import { contentBase, formatBytes, libraryTitle, mediaKind, memberUrl, servedOnApiOrigin } from './fridgeContent.js';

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
