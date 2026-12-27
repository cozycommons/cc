import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import HeroPick from './HeroPick.jsx';
import StationHours from './StationHours.jsx';
import { classicCue, OddsPill } from './StationParts.jsx';
import StationSheet from './StationSheet.jsx';

vi.mock('../api.js', () => ({ getUrl: () => 'https://api.example.test' }));

const at = (over) => ({
  station: 'Broadway & Morris St', station_id: 'a', lat: 40.7, lng: -74, how: 'here', travel_min: 0, walk_min: 0, walk_back_min: 0,
  bikes: 0, ebikes: 0, open_docks: 20, docks_disabled: 0, reported_s: 60, status: 'empty', chance: 0, wait_min: 25,
  expected_min: 25, verdict: { tone: 'skip', text: '' }, ...over,
});
const there = (over) => at({ station: 'State St', station_id: 'b', how: 'walk', travel_min: 4, walk_min: 4, bikes: 8, status: 'available',
  chance: 0.9, wait_min: 10, expected_min: 5, verdict: { tone: 'go', text: '' }, ...over });

function sheet(here, others, best, props = {}) {
  render(<StationSheet need="bike" result={{ need: 'bike', station: here, options: [here, ...others], best, conditions: props.conditions }}
    onClose={() => {}} onSelectStation={() => {}} onPlan={() => {}} onStartHere={() => {}} onTypicalHours={() => {}} {...props} />);
  const region = screen.getByRole('region', { name: `At ${here.station}` });
  return { region, pill: region.querySelector('.bk-badge').textContent,
    badges: [...region.querySelectorAll('.bk-decide__label .bk-badge')].map((n) => n.textContent) };
}

describe('best pick', () => {
  it('matches its top edge to its pill', () => {
    render(<HeroPick station={at()} need="bike" onInspect={() => {}} />);
    const card = screen.getByRole('article');
    expect(card.querySelector('.bk-badge').textContent).toBe('Wait');
    expect([card.className, card.querySelector('.bk-badge').className]).toEqual(['bk-hero bk-tone--risky', 'bk-badge bk-tone--risky']);
  });
});

describe('classic cue', () => {
  it.each([[1, 1, 'E-bikes only'], [2, 2, 'E-bikes only'], [3, 2, null], [4, 3, 'Only 1 classic'], [0, 0, null]])(
    '%i bikes, %i electric', (bikes, ebikes, cue) => {
      expect(classicCue({ bikes, ebikes }, 'bike')).toBe(cue);
      expect(classicCue({ bikes, ebikes }, 'ebike')).toBeNull();
    });
});

describe('station sheet', () => {
  it('names the state, not "Wait", when moving on is the advice', () => {
    const move = there();
    const { region, pill, badges } = sheet(at(), [move], move);
    expect(pill).toBe('Empty');
    expect(within(region).getByRole('heading', { name: 'Walk to State St' })).toBeTruthy();
    expect(badges).toEqual(['Faster']);
    // One clear primary: the place it says to go.
    expect(within(region).getByRole('link', { name: 'Directions to State St' }).className).toBe('bk-cta');
    expect(within(region).getByRole('link', { name: 'Directions to Broadway & Morris St' }).className).toContain('bk-cta--quiet');
  });

  it('says "Wait" only when waiting here wins', () => {
    const here = at({ wait_min: 4, expected_min: 4 });
    const { pill, badges } = sheet(here, [there({ expected_min: 9 })], here);
    expect(pill).toBe('Wait');
    expect(screen.getByRole('heading', { name: 'Wait here, about 4 min' })).toBeTruthy();
    expect(badges).toEqual(['Faster']);
  });

  it.each([
    ['closed', 'Closed', { status: 'closed', chance: null, wait_min: null, expected_min: null }],
    ['unknown', 'Not reporting', { status: 'unknown', chance: null, wait_min: null, expected_min: null, verdict: { tone: 'unknown' } }],
    ['empty', 'Empty', { wait_min: null, expected_min: 60 }],
  ])('awards no "Faster" against a %s station', (_, label, over) => {
    const move = there();
    const { region, pill, badges } = sheet(at(over), [move], move);
    expect(pill).toBe(label);
    expect(badges).toEqual([]);
    expect(region.querySelectorAll('.bk-decide__total')[1].textContent).toBe('—');
    expect(region.textContent).not.toContain('60 min');
  });

  it('invents no hour-long wait when nothing nearby refills', () => {
    const here = at({ wait_min: null, expected_min: 60 });
    const { region, pill, badges } = sheet(here, [], here);
    expect([pill, badges]).toEqual(['Empty', []]);
    expect(within(region).getByRole('heading', { name: 'No bike nearby soon' })).toBeTruthy();
    expect(within(region).getByText('Rarely any at this hour')).toBeTruthy();
    expect(region.textContent).not.toContain('60 min');
  });

  it('calls a better bet "Safer" only when it is, and "Faster" when it is just that', () => {
    const here = at({ status: 'available', bikes: 1, chance: 0.5, expected_min: 14, walk_min: 6, verdict: { tone: 'risky' } });
    sheet(here, [], here, { arrival: here, nearBest: there({ chance: 0.5, expected_min: 8 }) });
    expect(screen.getByRole('heading', { name: 'Faster: State St' })).toBeTruthy();
    expect(screen.queryByText(/Safer/)).toBeNull();
  });

  it('leads with directions to a stocked station, and keeps the weather in view', () => {
    const here = at({ status: 'available', bikes: 9, ebikes: 8, chance: 1, expected_min: 0, verdict: { tone: 'go' } });
    const { region } = sheet(here, [], here, { conditions: { note: 'Heavy rain, 12°C: refills are slower.', alerts: [] } });
    expect(within(region).getByRole('link', { name: 'Directions to Broadway & Morris St' }).className).toBe('bk-cta');
    expect(within(region).getByRole('button', { name: 'Typical hours' })).toBeTruthy();
    expect(within(region).getByText('Heavy rain, 12°C · slower refills')).toBeTruthy();
    expect(within(region).getByText('Only 1 classic')).toBeTruthy();
  });
});

describe('best pick', () => {
  it('shows a dash instead of a made-up total', () => {
    render(<HeroPick station={at({ wait_min: null, expected_min: 63, walk_min: 3 })} need="bike" onInspect={() => {}} />);
    expect(document.querySelector('.bk-hero__time').textContent).toBe('—3 min walk, wait unknown');
    expect(screen.getByText('Rarely any at this hour')).toBeTruthy();
  });

  it('warns with the icon as well as the words', () => {
    const icon = (p) => {
      const { container, unmount } = render(<OddsPill p={p} />);
      const name = container.querySelector('svg').getAttribute('class');
      unmount();
      return name;
    };
    expect(icon(0.95)).toContain('shield-check');
    expect(icon(0.5)).toContain('triangle-alert');
    expect(icon(0.1)).toContain('triangle-alert');
    expect(icon(null)).not.toMatch(/shield|triangle/);
  });
});

describe('typical hours', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('offers a retry when the hours do not load', async () => {
    let up = false;
    vi.stubGlobal('fetch', vi.fn(async () => (up
      ? { ok: true, status: 200, json: async () => ({ departures: Array(48).fill(2), arrivals: Array(48).fill(2) }) }
      : { ok: false, status: 503, json: async () => ({}) })));
    render(<StationHours station="a" weekend={0} hour={8} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load');
    up = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Bikes in and out usually balance at every hour.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
