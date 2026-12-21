import { describe, expect, it } from 'vitest';
import { isMapLink, parseDirectMapLink } from './mapLink.js';

describe('Google & Apple Maps link import', () => {
  it('detects supported share URLs inside pasted text', () => {
    expect(isMapLink('Check this out https://maps.app.goo.gl/AbCd123')).toBe(true);
    expect(isMapLink('https://www.google.com/maps/dir/A/B/@40.74,-73.99,14z')).toBe(true);
    expect(isMapLink('https://maps.apple.com/?ll=40.73,-73.99&q=Spot')).toBe(true);
    expect(isMapLink('https://example.com/maps')).toBe(false);
    expect(isMapLink('W 34 St')).toBe(false);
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
