import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import FrozenApp from './FrozenApp.jsx';

vi.mock('../components/SiteHeader.jsx', () => ({ default: () => null }));
vi.mock('../api.js', () => ({ getUrl: () => 'https://api.test' }));
afterEach(() => { localStorage.clear(); vi.useRealTimers(); });

const pullF = () => Number(screen.getByText('Pull it out at').nextSibling.textContent.replace('°F', ''));

it('plans a one inch steak in the pan, well short of the doneness it rests to', () => {
  render(<FrozenApp />);
  expect(pullF()).toBeGreaterThan(100);
  expect(pullF()).toBeLessThan(115);
  expect(screen.getByText('flip every minute')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('radio', { name: 'Rare, 125°F' }));
  expect(pullF()).toBeLessThan(107);
});

it('finishes a thick steak in the oven and says the oven is below the USDA minimum', () => {
  render(<FrozenApp />);
  fireEvent.click(screen.getByRole('button', { name: 'Thickness +½″' }));
  expect(pullF()).toBe(125);
  expect(screen.getByText('90 seconds a side')).toBeInTheDocument();
  expect(screen.queryByText('flip every minute')).toBeNull();
  expect(screen.getByRole('link', { name: 'USDA minimum of 325°F' })).toBeInTheDocument();
});

it('keeps the steak for the next visit', () => {
  render(<FrozenApp />).unmount();
  const first = render(<FrozenApp />);
  fireEvent.click(screen.getByRole('button', { name: 'Thickness −⅛″' }));
  first.unmount();
  render(<FrozenApp />);
  expect(screen.getByText('⅞″')).toBeInTheDocument();
});

it('starts a clock and offers alarms at the times on screen, which stay put if the plan changes', () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 31, 18, 0) });
  render(<FrozenApp />);
  fireEvent.click(screen.getByRole('button', { name: 'The steak is in the pan' }));
  const alarms = () => new URL(screen.getByRole('link', { name: 'Set alarms in my calendar' }).href).searchParams;
  const { at, what, start, early } = { at: alarms().getAll('at').map(Number), what: alarms().getAll('what'),
    start: alarms().get('start'), early: alarms().get('early') };
  expect(start).toBe(String(new Date(2026, 11, 31, 18, 0).getTime() / 1000));
  expect(early).toBe('0');
  expect(at).toEqual([8, 12]);
  expect(what[0]).toMatch(/^Start checking the steak\. Pull it at 1\d\d°F$/);
  expect(screen.getByText('6:08 PM')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('radio', { name: 'Rare, 125°F' }));
  expect(alarms().getAll('what')).toEqual(what);
  fireEvent.click(screen.getByRole('button', { name: 'End cook' }));
  expect(screen.getByRole('button', { name: 'The steak is in the pan' })).toBeInTheDocument();
});
