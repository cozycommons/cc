import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import FishApp from './FishApp.jsx';

vi.mock('../components/SiteHeader.jsx', () => ({ default: () => null }));
beforeEach(() => { render(<FishApp />); });
afterEach(() => localStorage.clear());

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
