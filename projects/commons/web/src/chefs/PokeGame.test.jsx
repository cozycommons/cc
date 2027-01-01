import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import FishApp from './FishApp.jsx';
import FrozenApp, { cue } from './FrozenApp.jsx';
import { auraFor, vibe } from './PokeGame.jsx';

vi.mock('../components/SiteHeader.jsx', () => ({ default: () => null }));
vi.mock('../api.js', () => ({ getUrl: () => 'https://api.test' }));
const six = new Date(2026, 11, 31, 18, 0);
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: six }); });
afterEach(() => { localStorage.clear(); vi.useRealTimers(); });

const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));
const pass = (minutes) => act(() => { vi.advanceTimersByTime(minutes * 60e3); });
const say = () => screen.getByRole('status').textContent;
const poke = (f) => {
  if (!screen.queryByRole('slider')) tap('Temp check');
  fireEvent.change(screen.getByRole('slider'), { target: { value: String(f) } });
  tap(`It says ${f}°F`);
};
const likelyWindow = () => screen.getByRole('img', { name: /Probably ready/ }).getAttribute('aria-label').match(/\d+/g).map(Number);

it('cooks a fish from squish to last poke, and won’t call it done under 145°F', () => {
  render(<FishApp />);
  expect(screen.getByText(/425°F oven\. Out at 140°F, about 20 min/)).toBeInTheDocument();
  tap('It’s in the oven');
  expect(say()).toMatch(/^About \d+ min$/);
  const before = likelyWindow();
  pass(10.1);
  expect(say()).toBe('Temp check!');
  poke(78);
  const after = likelyWindow();
  expect(after[1] - after[0]).toBeLessThan(before[1] - before[0]);
  poke(141);
  expect(say()).toBe('Take it out!');
  expect(screen.queryByRole('slider')).toBeNull(); // nothing to check until it has rested
  pass(5.1);
  poke(144);
  expect(say()).toBe('Back in!');
  pass(3.1);
  poke(146);
  expect(say()).toBe('Perfect. W cook');
  expect(screen.getByText('+1,000 aura')).toBeInTheDocument();
  tap('Undo');
  expect(localStorage.getItem('chefs.aura')).toBe('0');
  poke(160);
  expect(say()).toBe('L. Bro got cooked');
  tap('Run it back');
  expect(screen.getByRole('button', { name: 'It’s in the oven' })).toBeInTheDocument();
});

it('undoes a slip of the thumb', () => {
  render(<FishApp />);
  tap('It’s in the oven');
  pass(10.1);
  poke(170);
  expect(say()).toBe('Take it out!');
  tap('Undo');
  expect(say()).toBe('Temp check!');
});

it('asks about the tip when a reading fits no fish', () => {
  render(<FishApp />);
  tap('It’s in the oven');
  pass(10.1);
  poke(35);
  expect(screen.getByText(/tip in the middle/)).toBeInTheDocument();
  expect(screen.queryByRole('img', { name: /Probably ready/ })).toBeNull();
  expect(screen.getByText(/^Temp check in 4:00/)).toBeInTheDocument();
});

it('keeps cooking through a reload, as it was started, and rings the phone at the next poke', () => {
  const first = render(<FishApp />);
  tap('It’s in the oven');
  const alarm = () => new URL(screen.getByRole('link', { name: 'Ping my phone' }).href).searchParams;
  expect(alarm().get('start')).toBe(String(six.getTime() / 1000));
  expect(alarm().get('early')).toBe('0');
  expect(alarm().getAll('at').map(Number)[0]).toBe(10);
  expect(alarm().getAll('what')[0]).toBe('Temp check the fish. Out at 140°F');
  first.unmount();
  pass(4);
  render(<FishApp />);
  expect(screen.getByText('Temp check in 6:00. Out at 140°F.')).toBeInTheDocument();
  tap('Stop cooking');
  expect(screen.getByText('How thicc?')).toBeInTheDocument();
});

it('remembers the food, one tap an eighth of an inch, and starts an opened fish thinner', () => {
  const first = render(<FishApp />);
  tap('Thicker');
  expect(screen.getByText('1 5/8″')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('radio', { name: 'Opened flat' }));
  expect(screen.getByText('3/4″')).toBeInTheDocument();
  expect(screen.getByText(/from the side/)).toBeInTheDocument();
  first.unmount();
  render(<FishApp />);
  expect(screen.getByText('3/4″')).toBeInTheDocument();
});

it('says so up front when the doneness is below the official one', () => {
  render(<FishApp />);
  expect(screen.getByText('Prep and safety')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('radio', { name: 'Softer, 135°F' }));
  expect(screen.getByText(/Below the FDA’s 145°F/)).toBeInTheDocument();
  expect(screen.getByText(/parasites/)).toBeInTheDocument();
});

it('flips a steak on time and lets it still be frozen', () => {
  render(<FrozenApp />);
  tap('It’s in the pan');
  expect(screen.getByText('Flip in').textContent).toBe('Flip in 2:00');
  pass(2.01);
  expect(say()).toBe('Flip!');
  pass(6);
  const [early] = likelyWindow();
  tap('Temp check');
  tap('It’s still frozen');
  expect(likelyWindow()[0]).toBeGreaterThan(early);
});

it('holds a 145°F steak to 145°F, and lets a medium rare one off a few degrees', () => {
  const finish = (name, f) => {
    const page = render(<FrozenApp />);
    fireEvent.click(screen.getByRole('radio', { name }));
    tap('It’s in the pan');
    poke(150);
    pass(5.1);
    poke(f);
    const said = say();
    tap(/Stop cooking|Run it back/);
    page.unmount();
    return said;
  };
  expect(finish('Medium well, 145°F', 143)).toBe('Back in!');
  expect(finish('Medium rare, 130°F', 127)).toBe('Perfect. W cook');
});

it('finishes a thick steak in the oven, without guessing a time', () => {
  localStorage.setItem('chefs.frozen', JSON.stringify({ mm: 38.1, target: 54.5 }));
  render(<FrozenApp />);
  expect(screen.getByText('Very hot pan, then a 275°F oven. Out at 125°F.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'USDA minimum of 325°F' })).toBeInTheDocument();
  tap('It’s in the pan');
  expect(say()).toBe('Let him cook');
  pass(3.01);
  expect(say()).toBe('Into the 275°F oven!');
  pass(15);
  expect(say()).toBe('Temp check!');
  poke(60);
  pass(4.1);
  poke(90);
  expect(screen.getByText(/^Temp check in 3:\d\d\. Out at 125°F/)).toBeInTheDocument();
});

it('calls the flips: two minutes a side, then every minute', () => {
  const thin = { mm: 25.4 };
  expect([0, 119, 120, 240, 299, 300, 610].map((s) => cue(thin, s).next.at)).toEqual([120, 120, 240, 300, 300, 360, 660]);
  expect([0, 120, 250, 305].map((s) => cue(thin, s).last?.at)).toEqual([undefined, 120, 240, 300]);
  expect(cue({ mm: 50 }, 400)).toEqual({ last: { at: 180, text: 'Into the 275°F oven!' }, next: undefined });
});

it('takes aura for overcooking, down past zero', () => {
  expect([145, 147, 150, 160].map((f) => auraFor(f, 145))).toEqual([1000, 1000, 700, -300]);
});

it('never talks up a number the game would send back', () => {
  const plan = { pullF: 140, okF: 145, doneF: 145 };
  expect([139, 140, 155].map((f) => vibe(f, plan, false))).toEqual(['lowkey almost him', 'I’M HIM. get me out', 'TOO HIM. GET ME OUT']);
  expect([144, 145, 160].map((f) => vibe(f, plan, true))).toEqual(['not him yet. back in', 'HE’S HIM', 'bro got COOKED cooked']);
});

it('reacts to the dial and to being booped', () => {
  render(<FishApp />);
  tap('It’s in the oven');
  tap('Temp check');
  expect(screen.getByText('Thermometer in the thickest part')).toBeInTheDocument();
  fireEvent.change(screen.getByRole('slider'), { target: { value: '141' } });
  expect(screen.getByText('I’M HIM. get me out')).toBeInTheDocument();
  tap('Not yet');
  fireEvent.pointerDown(screen.getByRole('img', { name: /pixel fish/ }));
  expect(screen.getByText('boop ×1')).toBeInTheDocument();
});
