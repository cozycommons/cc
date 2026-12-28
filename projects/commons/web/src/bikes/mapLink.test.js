import { afterEach, describe, expect, it, vi } from 'vitest';
import { importMapLink, isMapLink, parseDirectMapLink } from './mapLink.js';

describe('Google & Apple Maps link import', () => {
  it('detects supported share URLs inside pasted text', () => {
    expect(isMapLink('Check this out https://maps.app.goo.gl/AbCd123')).toBe(true);
    expect(isMapLink('https://www.google.com/maps/dir/A/B/@40.74,-73.99,14z')).toBe(true);
    expect(isMapLink('https://maps.apple.com/?ll=40.73,-73.99&q=Spot')).toBe(true);
    expect(isMapLink('https://example.com/maps')).toBe(false);
    expect(isMapLink('W 34 St')).toBe(false);
    expect(isMapLink('https://example.com, map http://share.google/abcd')).toBe(true);
  });

  it('parses Google Maps directions directly client-side', () => {
    const url = 'https://www.google.com/maps/dir/6+Ave+%26+W+34+St/Union+Square/@40.742,-73.989,14z/data=!4m14!4m13!1m5!1m1!1s0x0!2m2!1d-73.98805!2d40.74964!1m5!1m1!1s0x0!2m2!1d-73.99036!2d40.73460!3e1';
    expect(parseDirectMapLink(url)).toEqual({
      kind: 'route',
      from: { name: '6 Ave & W 34 St', lat: 40.74964, lng: -73.98805 },
      to: { name: 'Union Square', lat: 40.7346, lng: -73.99036 },
    });
  });

  it('parses Google Maps place pins using exact !3d/!4d coordinates', () => {
    const url = "https://www.google.com/maps/place/L'Industrie+Pizzeria/@40.71,-73.95,17z/data=!3m1!4b1!4m6!3m5!1s0x0!8m2!3d40.71160!4d-73.95780";
    expect(parseDirectMapLink(url)).toEqual({
      kind: 'place',
      destination: { name: "L'Industrie Pizzeria", lat: 40.7116, lng: -73.9578 },
    });
  });

  it('returns null for short maps.app.goo.gl links so they fall back to backend expansion', () => {
    expect(parseDirectMapLink('https://maps.app.goo.gl/abc123')).toBeNull();
  });

  it('rejects coordinates outside the Citi Bike area', () => {
    expect(() => parseDirectMapLink('https://www.google.com/maps/place/Paris/@48.8584,2.2945,15z'))
      .toThrow(/outside the Citi Bike area/i);
  });
});

vi.mock('../api.js', () => ({ getUrl: () => 'https://api.example.test' }));
afterEach(() => vi.unstubAllGlobals());

it.each(['share.google', 'g.co/kgs', 'g.co/maps', 'maps.apple/p', 'goo.gl/maps', 'maps.app.goo.gl'])(
  'normalizes %s links and delegates short URLs to the server', async (host) => {
    const text = `Shared via http://${host}/abc_123-`;
    expect(isMapLink(text)).toBe(true);
    expect(parseDirectMapLink(text)).toBeNull();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ kind: 'place' }) })));
    await importMapLink(text);
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get('url')).toBe(`https://${host}/abc_123-`);
  },
);

it('validates paths and authorities before parsing coordinates', () => {
  for (const path of ['g.co/wrong/abcd', 'maps.apple/abcd', 'share.google/a/abcd', 'google.com/mapsx',
    'user@maps.apple.com/', 'maps.apple.com:443/', 'google.com/search', 'maps.apple/p/ab%2Fcd']) {
    const link = `https://${path}?q=40.73,-73.99`;
    expect(isMapLink(link)).toBe(false);
    expect(parseDirectMapLink(link)).toBeNull();
  }
  expect(parseDirectMapLink('http://m.google.com/maps?q=40.73,-73.99').destination.lat).toBe(40.73);
  expect(parseDirectMapLink('http://maps.apple.com/place?coordinate=40.73,-73.99&name=Cafe').destination.name).toBe('Cafe');
});

it('recognizes unified Apple directions, search and place links', () => {
  const base = 'https://maps.apple.com/';
  const route = parseDirectMapLink(base + 'directions?source=40.74,-73.99&destination=40.75,-73.98');
  expect(route.from.lat).toBe(40.74);
  expect(route.to.lat).toBe(40.75);
  expect(parseDirectMapLink(base + 'directions?source=&destination=40.75,-73.98').from).toBeNull();
  expect(parseDirectMapLink(base + 'search?query=40.74,-73.99').destination.lat).toBe(40.74);
  expect(parseDirectMapLink(base + 'search?query=The+UPS+Store')).toBeNull();
});

it('uses a Google search viewport only for bias and accepts a direct search query', () => {
  const base = 'https://www.google.com/';
  expect(parseDirectMapLink(base + 'maps/search/Target/@40.71,-73.98,16z')).toBeNull();
  expect(parseDirectMapLink(base + 'maps/search/40.74,-73.99/@40.71,-73.98,16z').destination.lat).toBe(40.74);
  expect(isMapLink(base + 'search?q=Target')).toBe(true);
  expect(isMapLink(base + 'search?query=Target')).toBe(false);
  expect(parseDirectMapLink(base + 'search?q=40.74,-73.99').destination.lat).toBe(40.74);
});
