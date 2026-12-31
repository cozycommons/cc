import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import FishApp from './FishApp.jsx';

vi.mock('../components/SiteHeader.jsx', () => ({ default: () => null }));
vi.mock('../api.js', () => ({ getUrl: () => 'https://api.test' }));
beforeEach(() => { render(<FishApp />); });
afterEach(() => { localStorage.clear(); vi.useRealTimers(); });

const pull = () => screen.getByText('Pull it out at').nextSibling.textContent;
const about = () => Number(/about (\d+) min/.exec(screen.getByText(/at 425°F, anywhere/).textContent)[1]);

it('pulls a fish short of the doneness it should read after the rest', () => {
  expect(pull()).toBe('140°F');
  expect(screen.getByText(/hasn’t reached 145°F/)).toBeInTheDocument();
  const fully = about();
  fireEvent.click(screen.getByRole('radio', { name: 'Softer, 135°F' }));
  expect(pull()).toBe('130°F');
  expect(about()).toBeLessThan(fully);
  expect(screen.getByRole('link', { name: 'FDA guidance' })).toBeInTheDocument();
});

it('starts a butterflied fish thinner and checks the flesh, not the backbone', () => {
  expect(screen.getByText(/touch the backbone/)).toBeInTheDocument();
  const whole = about();
  fireEvent.click(screen.getByRole('radio', { name: 'Butterflied' }));
  expect(screen.getByText('¾″')).toBeInTheDocument();
  expect(screen.queryByText(/touch the backbone/)).toBeNull();
  expect(about()).toBeLessThan(whole);
});

it('starts a clock and offers alarms at the times on screen, which stay put if the plan changes', () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 31, 18, 0) });
  fireEvent.click(screen.getByRole('button', { name: 'The fish is in the oven' }));
  const alarms = () => new URL(screen.getByRole('link', { name: 'Set alarms in my calendar' }).href).searchParams;
  const { at, what, start, early } = { at: alarms().getAll('at').map(Number), what: alarms().getAll('what'),
    start: alarms().get('start'), early: alarms().get('early') };
  expect(start).toBe(String(new Date(2026, 11, 31, 18, 0).getTime() / 1000));
  expect(early).toBe('0');
  expect(at).toEqual([13, 20]);
  expect(what[0]).toMatch(/^Start checking the fish\. Pull it at 1\d\d°F$/);
  expect(screen.getByText('6:13 PM')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('radio', { name: 'Softer, 135°F' }));
  expect(alarms().getAll('what')).toEqual(what);
  fireEvent.click(screen.getByRole('button', { name: 'End cook' }));
  expect(screen.getByRole('button', { name: 'The fish is in the oven' })).toBeInTheDocument();
});
