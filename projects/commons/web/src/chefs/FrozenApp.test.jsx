import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import FrozenApp from './FrozenApp.jsx';

vi.mock('../components/SiteHeader.jsx', () => ({ default: () => null }));
afterEach(() => localStorage.clear());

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
