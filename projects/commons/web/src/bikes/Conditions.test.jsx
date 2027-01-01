import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Conditions, { WeatherChip } from './Conditions.jsx';

describe('conditions', () => {
  afterEach(() => vi.useRealTimers());

  it('says why this hour is unusual and passes on Citi Bike alerts', () => {
    render(<Conditions conditions={{
      note: 'Heavy rain, 12°C: about 58% fewer trips than usual, so refills are slower.',
      weather: { sky: 'heavy rain', temp_c: 12, snow_72h_cm: 0 }, alerts: [{ summary: 'Service paused for the storm.' }],
    }} />);
    expect(screen.getByText(/^Heavy rain, 12°C/)).toBeTruthy();
    expect(screen.getByText('Service paused for the storm.')).toBeTruthy();
  });

  it('stays quiet on an ordinary hour when there is no forecast to show', () => {
    const { container } = render(<Conditions conditions={{ note: null, alerts: [], weather: { sky: 'dry', temp_c: 17 } }} />);
    expect(container.textContent).toBe('');
  });

  const hours = [[17, '5 PM', 48, 25, 'Cloudy'], [18, '6 PM', 47, 20, 'Cloudy'], [19, '7 PM', 46, 10, 'Cloudy'], [20, '8 PM', 45, 5, 'Partly cloudy'],
    [21, '9 PM', 44, 0, 'Clear'], [22, '10 PM', 43, null, 'Clear']]
    .map(([hour, label, temp_f, precip_prob, summary]) => ({ hour, label, temp_f, precip_prob, summary, wind_mph: 5 }));
  const MILD = { sky: 'dry', condition: 'clear', temp_c: 12, temp_f: 54, feels_like_f: 53, wind_mph: 4, summary: 'Clear', high_f: 58, low_f: 41,
    next_precip: { state: 'dry', text: 'Dry next 12h' }, next_hours: hours, location: 'Central Park, NYC' };
  const RAINY = { ...MILD, sky: 'rain', condition: 'rain', temp_f: 44, feels_like_f: 38, wind_mph: 16, summary: 'Rain',
    next_precip: { state: 'active', kind: 'rain', until_hour: 18, until: '6 PM', text: 'Rain until ~6 PM' } };
  const show = (weather, over = {}, props = {}) => {
    const { container } = render(<Conditions conditions={{ factor: 1, holiday: null, note: null, alerts: [], weather, ...over }} {...props} />);
    return { line: container.querySelector('summary'), panel: container.querySelector('.bk-weather__panel'),
      cues: [...container.querySelectorAll('.bk-weather__cue')].map((n) => n.textContent) };
  };

  it('shows the weather on an ordinary day, with nothing to warn about', () => {
    const { line, cues } = show(MILD);
    expect(line.textContent).toBe('New York weather: 54°F · ClearForecast');
    expect(cues).toEqual([]);
  });

  it('opens the forecast in one tap', () => {
    const { line, panel } = show(MILD);
    const details = line.closest('details');
    expect(details.open).toBe(false);
    fireEvent.click(line);
    expect(details.open).toBe(true);
    expect([...panel.querySelectorAll('dl > div')].map((n) => n.textContent)).toEqual(['Feels like53°F', 'Wind4 mph', 'TodayH 58° · L 41°']);
    expect(within(panel).getByText('Dry next 12h')).toBeTruthy();
    const strip = within(within(panel).getByRole('list', { name: 'Next 6 hours' })).getAllByRole('listitem');
    expect(strip).toHaveLength(6);
    expect(strip[0].textContent).toBe('5 PM: 48°F, Cloudy, 25% chance of rain or snow5P48°25%');
    // A small or unknown chance is not worth a number.
    expect(strip[2].textContent).toBe('7 PM: 46°F, Cloudy7P46°');
    expect(strip[5].textContent).toBe('10 PM: 43°F, Clear10P43°');
    expect(panel.querySelector('.cc-caption').textContent).toBe('Central Park, NYC · Open-Meteo');
    const source = within(panel).getByRole('link', { name: 'Open-Meteo' });
    expect([source.href, source.target, source.rel]).toEqual(['https://open-meteo.com/', '_blank', 'noopener noreferrer']);
  });

  it('warns of rain on the way, a wind and a colder feel', () => {
    const soon = (over) => ({ ...MILD, temp_f: 44, feels_like_f: 38, wind_mph: 16, summary: 'Cloudy',
      next_precip: { state: 'soon', kind: 'rain', in_min: 160, at: '5 PM', prob: 70, text: 'Rain around 5 PM', ...over } });
    const { cues, panel } = show(soon());
    expect(cues).toEqual(['Rain ~5 PM', 'Feels 38°', '16 mph']);
    expect(within(panel).getByText('Rain around 5 PM · 70% chance')).toBeTruthy();
    expect(show(soon({ in_min: 30, text: 'Rain in ~30 min' })).cues[0]).toBe('Rain in ~30m');
    expect(show(soon({ kind: 'snow', text: 'Snow around 5 PM' })).cues[0]).toBe('Snow ~5 PM');
  });

  it('says when rain ends and what it does to refills', () => {
    const { cues, panel } = show(RAINY, { factor: 0.43 });
    expect(cues).toEqual(['Rain until ~6 PM', '57% fewer rides', 'Feels 38°', '16 mph']);
    // The panel adds to the badge, and does not repeat it.
    expect(within(panel).getByText('Rain should stop around 6 PM')).toBeTruthy();
    expect(panel.textContent).not.toContain('Rain until ~6 PM');
    expect(within(panel).getByText('Rain cuts rides ~57%, so refills are slower.')).toBeTruthy();
    // With fewer cues there is room for the sky, which already says "Rain".
    const calm = show({ ...RAINY, feels_like_f: 43, wind_mph: 4 }, { factor: 0.43 });
    expect(calm.line.querySelector('.bk-weather__now').textContent).toBe('New York weather: 44°F · Rain');
    expect(calm.cues).toEqual(['Until ~6 PM', '57% fewer rides']);
    expect(show({ ...RAINY, feels_like_f: 43, wind_mph: 4, summary: 'Cloudy' }).cues).toEqual(['Rain until ~6 PM']);
  });

  it('keeps a mere chance of rain out of the badges, and in the panel', () => {
    const maybe = (prob, text, summary) => show({ ...MILD, next_precip: { state: 'possible', kind: 'rain', at: '6 PM', prob, text },
      next_hours: [{ hour: 18, label: '6 PM', temp_f: 50, precip_prob: prob, summary }] });
    for (const [prob, text, summary] of [[12, 'Slight chance of rain around 6 PM (12%)', 'Rain'], [70, '70% chance of rain around 6 PM', 'Cloudy'],
      [80, '80% chance of rain around 6 PM', 'Cloudy']]) {
      const { cues, panel } = maybe(prob, text, summary);
      expect(cues).toEqual([]);
      expect(within(panel).getByText(text)).toBeTruthy();
      expect(panel.textContent).not.toContain('Dry next');
      // A rain icon always has its odds, however small.
      expect(panel.querySelector('li .bk-weather__chance').textContent).toBe(`${prob}%`);
    }
  });

  it('announces light rain once it is likely enough', () => {
    const { cues, panel } = show({ ...MILD, next_precip: { state: 'soon', kind: 'rain', in_min: 100, at: '6 PM', prob: 45, text: 'Rain around 6 PM' } });
    expect(cues).toEqual(['Rain ~6 PM']);
    expect(within(panel).getByText('Rain around 6 PM · 45% chance')).toBeTruthy();
  });

  it('blames rain that has stopped as earlier rain', () => {
    const stopped = { ...MILD, condition: 'rain' };
    expect(within(show(stopped, { factor: 0.43 }).panel).getByText('Earlier rain: ~57% fewer rides this hour.')).toBeTruthy();
    expect(within(show({ ...stopped, condition: 'freezing_snow' }, { factor: 0.17 }).panel).getByText('Earlier snow: ~83% fewer rides this hour.')).toBeTruthy();
    // Cold, and snow on the ground, are not over.
    expect(show({ ...stopped, condition: 'after_snow' }, { factor: 0.6 }).panel.textContent).toContain('Snow on the ground cuts rides ~40%');
    // Rain that has just started is not yet in the hour's rides.
    const started = show({ ...RAINY, condition: 'clear' });
    expect(started.cues[0]).toBe('Rain until ~6 PM');
    expect(started.panel.textContent).not.toMatch(/Dry|Earlier|cuts rides/);
  });

  it('labels a later departure with its time', () => {
    const { line, panel } = show({ ...MILD, at: 'At 6:30 PM', condition: 'rain' }, { factor: 0.43 }, { compact: true });
    expect(line.querySelector('.bk-weather__at').textContent).toBe('At 6:30 PM');
    expect(within(panel).getByText('Earlier rain: ~57% fewer rides that hour.')).toBeTruthy();
    expect(show(MILD).line.querySelector('.bk-weather__at')).toBeNull();
  });

  it('says when a forecast over an hour old was fetched', () => {
    vi.useFakeTimers({ now: new Date('2026-12-27T16:15:00-05:00') });
    const caption = (fetched_at) => show({ ...MILD, fetched_at }).panel.querySelector('.cc-caption').textContent;
    expect(caption('2026-12-27T15:10:00-05:00').replace(/\s/g, ' ')).toBe('Central Park, NYC · Open-Meteo · Updated 3:10 PM');
    expect(caption('2026-12-27T15:45:00-05:00')).toBe('Central Park, NYC · Open-Meteo');
    expect(caption(null)).toBe('Central Park, NYC · Open-Meteo');
  });

  it('gives each hour its own column when 1 AM comes twice', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const twice = ['2026-11-01T01:00-04:00', '2026-11-01T01:00-05:00'].map((time) => ({ time, hour: 1, label: '1 AM', temp_f: 50, summary: 'Clear' }));
    expect(show({ ...MILD, next_hours: twice }).panel.querySelectorAll('li')).toHaveLength(2);
    expect(show({ ...MILD, next_hours: twice.map((h) => ({ ...h, time: undefined })) }).panel.querySelectorAll('li')).toHaveLength(2);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('fits in a chip, with rain that is on the way or falling', () => {
    const chip = (weather) => render(<WeatherChip weather={weather} />).container;
    expect(chip(MILD).textContent).toBe('New York weather: 54°F · Clear. Open the forecast');
    expect(chip(RAINY).querySelector('.is-wet').textContent).toBe('Rain until ~6 PM');
    expect(chip({ ...MILD, next_precip: { state: 'possible', kind: 'rain', prob: 70, text: '70% chance of rain around 6 PM' } }).querySelector('.is-wet')).toBeNull();
    expect(chip(null).textContent).toBe('');
  });

  it('keeps to two cues in a station card, and still passes on alerts', () => {
    expect(show(RAINY, { factor: 0.43, alerts: [{ summary: 'Service paused for the storm.' }] }, { compact: true }).cues).toEqual(['Until ~6 PM', 'Slower refills']);
    expect(screen.getByRole('status').className).toBe('is-alert');
  });

  it('names a holiday, and reads the live feed\u2019s own factor', () => {
    const { cues, panel } = show(MILD, { holiday: 'Labor Day' });
    expect(cues).toEqual(['Holiday']);
    expect(within(panel).getByText('Labor Day: rides like a weekend.')).toBeTruthy();
    const { container } = render(<Conditions conditions={{ weather: { ...RAINY, factor: 0.43 } }} />);
    expect(container.textContent).toContain('57% fewer rides');
  });
});
