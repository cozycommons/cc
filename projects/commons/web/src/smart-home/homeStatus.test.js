// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readHome } from './homeStatus.js';

const NOW = Date.parse('2026-12-25T12:00:00Z');
const device = (name, room, category, state, attributes = {}) => ({ entity_id: name, name, room, category, state, attributes });

function home(devices, { minutesOld = 0, summary = {}, source = 'live' } = {}) {
  return readHome({
    profile: { layout: { rooms: [{ id: 'living_room', name: 'Living room' }, { id: 'bedroom', name: 'Bedroom' }, { id: 'bathroom', name: 'Bathroom' }] } },
    snapshot: { source_mode: source, received_at: new Date(NOW - minutesOld * 60_000).toISOString(), devices, summary },
  }, NOW);
}

describe('readHome', () => {
  it('sums up a normal home in one sentence', () => {
    const result = home([
      device('Corner lamp', 'living_room', 'plug', 'on'),
      device('Ceiling light', 'living_room', 'light', 'on'),
      device('Coffee maker', 'living_room', 'plug', 'on'),
      device('Bedroom AC', 'bedroom', 'climate', 'idle', { current_f: 68.2 }),
      device('Sink sensor', 'bath', 'leak', 'dry'),
    ]);
    expect(result.headline).toBe('Two lights on, bedroom 68°, no leaks');
    expect(result.updated).toBe('Updated just now');
    expect(result.rooms[0].detail).toBe('Corner lamp and Ceiling light are on.');
    expect(result.rooms[2].detail).toBe('No leaks.');
  });

  it('puts a leak first and marks the room', () => {
    const result = home([device('Sink sensor', 'bathroom', 'leak', 'wet')]);
    expect(result).toMatchObject({ headline: 'Water detected: Sink sensor', urgent: true });
    expect(result.rooms[2].wet).toBe(true);
  });

  it('never reports a stale home as fine', () => {
    const quiet = home([device('Sink sensor', 'bathroom', 'leak', 'dry')], { minutesOld: 90 });
    expect(quiet.headline).toBe('Your home has stopped sending updates');
    expect(quiet.updated).toBe('Last updated 1 hr ago');

    const wet = home([device('Sink sensor', 'bathroom', 'leak', 'wet')], { minutesOld: 90 });
    expect(wet.headline).toBe('Water was detected: Sink sensor');
    expect(wet.alerts).toContain('Your home has stopped sending updates.');
  });

  it('does not claim "no leaks" without a working sensor', () => {
    expect(home([device('Lamp', 'bedroom', 'light', 'off')]).headline).toBe('Lights off');
    const silent = home([device('Sink sensor', 'bathroom', 'leak', 'unavailable')]);
    expect(silent.headline).not.toMatch(/leak/);
    expect(silent.alerts).toEqual(['Sink sensor is not responding.']);
    expect(silent.rooms[2].detail).toBe('Sink sensor is not responding.');
  });

  it('treats a home that has never sent data as not connected', () => {
    expect(readHome({ profile: { layout: { rooms: [] } }, snapshot: null }, NOW).connected).toBe(false);
  });
});
