import React from 'react';
import {act, cleanup, fireEvent, render, screen, within} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import CoachPanel from './CoachPanel.jsx';
import {engineWorker} from './coach.fixture.js';
import {textContrasts} from './contrast.fixture.js';
import {firstStop, stepFrom, tally} from './review.js';
import {createCoachClient} from './wasm-coach.js';

afterEach(cleanup);

const DELTA = {optimal: 0, near_equal: 20, inaccuracy: 90, mistake: 260, blunder: 700};
const LETTERS = {o: 'optimal', e: 'near_equal', i: 'inaccuracy', m: 'mistake', b: 'blunder'};
const placed = x => ({piece: 'O', rotation: 'north', x, y: 0, hold: false});

/** One judged move per letter: optimal, equal, inaccuracy, mistake or blunder. */
const game = (letters, says = 'Reason') => [...letters].map((letter, i) => {
  const grade = LETTERS[letter];
  return {
    number: i + 1, played: placed(0),
    state: {ruleset: 'tetris_friends', board: [], active: 'O', hold: null, queue: []},
    report: {
      rank: 'BA', headline: {text: `${says} ${i + 1}.`}, best_line: [{choice: placed(4)}],
      proven_facts: [{kind: 'lines_sent', played: 0, best: 4, delta: -4}],
      estimated_advantage: {grade, score_delta: DELTA[grade], about_equal: 'oe'.includes(letter), terms: []},
    },
  };
});
const panel = (review, more) => <CoachPanel rank="BA" finished view={{review, locks: 9, hint: null, guide: null}} {...more} />;
const show = (letters, more) => render(panel(game(letters), more));
const piece = () => Number(/^Piece (\d+) of/.exec(screen.getByRole('heading', {name: /^Piece /}).textContent)[1]);
const press = (key, more) => fireEvent.keyDown(document.body, {key, ...more});
const button = name => screen.getByRole('button', {name});

describe('the summary', () => {
  it.each([
    ['obmmie', '1 blunder, 2 mistakes, 1 inaccuracy'],
    ['bbii', '2 blunders, 2 inaccuracies'],
    ['oeo', ''],
  ])('counts the costly moves of %s', (letters, said) => expect(tally(game(letters))).toBe(said));

  it('says that a game was clean, or that nothing could be judged', () => {
    show('oeo');
    expect(screen.getByText('No mistakes found.')).toBeInTheDocument();
    expect(screen.queryByRole('button', {name: 'Next mistake'})).toBeNull();
    expect(screen.queryByText('[')).toBeNull();
    expect(button('Next piece')).toBeInTheDocument();
    cleanup();
    show('');
    expect(screen.getByText('No pieces to review.')).toBeInTheDocument();
    expect(screen.queryByRole('group', {name: 'Step through the game'})).toBeNull();
    expect(() => press(']')).not.toThrow();
  });

  it('has nothing to step through in a game of one piece', () => {
    show('b');
    expect(piece()).toBe(1);
    expect(screen.queryByRole('group', {name: 'Step through the game'})).toBeNull();
  });
});

it('opens at the first mistake, or else at the costliest move', () => {
  expect(['oiemb', 'ombo', 'oeioi', 'ooo'].map(letters => firstStop(game(letters)))).toEqual([3, 1, 2, 0]);
});

it('finds the next mistake either way and stays put without one', () => {
  const moves = game('omoibo');
  const to = (at, by, mistakes) => stepFrom(moves, at, {by, mistakes});
  expect([to(0, 1, true), to(1, 1, true), to(4, 1, true), to(4, -1, true), to(1, -1, true)]).toEqual([1, 4, 4, 1, 1]);
  expect([to(0, -1), to(2, 1), to(5, 1)]).toEqual([0, 3, 5]);
});

describe('stepping', () => {
  it('jumps between mistakes and steps piece by piece with the buttons', () => {
    show('oomoibo');
    expect(piece()).toBe(3);
    expect(screen.getByRole('heading', {name: 'Piece 3 of 7 Mistake, 2.6 lines behind'})).toBeInTheDocument();
    fireEvent.click(button('Next mistake'));
    expect(piece()).toBe(6);
    expect(screen.getByText('Reason 6.')).toBeInTheDocument();
    fireEvent.click(button('Prev piece'));
    expect(piece()).toBe(5);
    fireEvent.click(button('Prev mistake'));
    expect(piece()).toBe(3);
    fireEvent.click(button('Next piece'));
    expect(piece()).toBe(4);
  });

  it('does the same with the keyboard, also several keys at once', () => {
    show('oomoibo');
    const seen = ['ArrowRight', ']', '[', 'ArrowLeft', 'ArrowLeft', 'ArrowLeft', ']'].map(key => {press(key); return piece();});
    expect(seen).toEqual([4, 6, 3, 2, 1, 1, 3]);
    act(() => {for (const key of ['ArrowRight', 'ArrowRight', ']']) document.body.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles: true}));});
    expect(piece()).toBe(6);
  });

  it('explains a costly move and keeps quiet about a good one', () => {
    show('mo');
    expect(screen.getByRole('row', {name: 'Lines sent 0 4'})).toBeInTheDocument();
    press('ArrowRight');
    expect(screen.getByRole('heading', {name: 'Piece 2 of 2 Best move'})).toBeInTheDocument();
    expect(screen.queryByText('Reason 2.')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('marks a button that leads nowhere without taking its focus', () => {
    show('mob');
    expect(button('Prev mistake')).toHaveAttribute('aria-disabled', 'true');
    expect(button('Next mistake')).toHaveAttribute('aria-disabled', 'false');
    button('Next mistake').focus();
    fireEvent.click(button('Next mistake'));
    expect(piece()).toBe(3);
    expect(button('Next mistake')).toHaveAttribute('aria-disabled', 'true');
    expect(button('Next mistake')).toHaveFocus();
    fireEvent.click(button('Next mistake'));
    expect(piece()).toBe(3);
  });

  it('names its keys and announces each step', () => {
    show('omo');
    const steps = within(screen.getByRole('group', {name: 'Step through the game'})).getAllByRole('button');
    expect(steps.map(each => [each.textContent, each.getAttribute('aria-keyshortcuts')])).toEqual(
      [['Prev mistake', '['], ['Next mistake', ']'], ['Prev piece', 'ArrowLeft'], ['Next piece', 'ArrowRight']]);
    const heading = screen.getByRole('heading', {name: /^Piece 2/});
    const reason = screen.getByText('Reason 2.').parentElement;
    for (const live of [heading, reason]) expect(live).toHaveAttribute('aria-live', 'polite');
    press('ArrowRight');
    expect(screen.getByRole('heading', {name: /^Piece 3/})).toBe(heading);
    expect(reason).toBeInTheDocument();
  });
});

describe('keys that are not for the review', () => {
  it.each([
    ['ArrowLeft', {altKey: true}], ['ArrowRight', {ctrlKey: true}], ['ArrowRight', {shiftKey: true}], ['ArrowRight', {metaKey: true}],
    ['[', {metaKey: true}], [']', {ctrlKey: true}], ['ArrowDown', {}], [' ', {}], ['constructor', {}],
  ])('leaves %s with %j to the browser', (key, more) => {
    show('omomo');
    press(']');
    expect(press(key, more)).toBe(true);
    expect(piece()).toBe(4);
  });

  it.each([['AltGr', {ctrlKey: true, altKey: true}], ['Option', {altKey: true}]])('takes a bracket typed with %s', (_, more) => {
    show('omomo');
    expect(press(']', more)).toBe(false);
    expect(piece()).toBe(4);
  });

  it.each([
    ['a text field', <input />], ['a list', <select />], ['a text area', <textarea />],
    ['an editor', <div contentEditable suppressContentEditableWarning />],
    ['a drill board', <div role="application" />], ['a dialog', <div role="dialog"><button type="button">Close</button></div>],
  ])('leaves the keys to %s', (_, element) => {
    const {container} = render(<><div data-testid="other">{element}</div>{panel(game('omo'))}</>);
    const other = container.querySelector('[data-testid=other]').firstChild;
    const target = other.querySelector('button') ?? other;
    for (const key of ['ArrowRight', '[', ']']) expect(fireEvent.keyDown(target, {key})).toBe(true);
    expect(piece()).toBe(2);
  });

  it('ignores a key that something else has used', () => {
    show('omo');
    const event = new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true, cancelable: true});
    event.preventDefault();
    act(() => {document.body.dispatchEvent(event);});
    expect(piece()).toBe(2);
  });

  it('listens only after the game and only while the review is there', () => {
    const {rerender} = show('omo', {finished: false});
    expect(press('ArrowRight')).toBe(true);
    expect(piece()).toBe(2);
    expect(screen.queryByText('←')).toBeNull();
    expect(button('Next piece')).not.toHaveAttribute('aria-keyshortcuts');
    fireEvent.click(button('Next piece'));
    expect(piece()).toBe(3);
    rerender(panel(null));
    expect(press('ArrowRight')).toBe(true);
  });
});

it('never opens another review at the place of the last one', () => {
  const {rerender} = show('omoob');
  press(']');
  expect(piece()).toBe(5);
  rerender(panel(game('oom', 'Other')));
  expect(piece()).toBe(3);
  expect(screen.getByText('Other 3.')).toBeInTheDocument();
  press('ArrowLeft');
  expect(piece()).toBe(2);
  rerender(panel(null));
  rerender(panel(game('bo')));
  expect(piece()).toBe(1);
});

it('keeps its place while the coach goes on talking', () => {
  const moves = game('omoob');
  const {rerender} = render(panel(moves));
  press(']');
  rerender(<CoachPanel rank="BA" finished view={{review: moves, locks: 9, hint: null, guide: null, why: ['Because.']}} />);
  expect(piece()).toBe(5);
});

it('does not take the keyboard from the game when a button is clicked', () => {
  show('omo', {finished: false});
  expect(fireEvent.mouseDown(button('Next piece'))).toBe(false);
});

it.each(['light', 'dark'])('keeps the review readable on the %s portal', async theme => {
  const client = createCoachClient(engineWorker());
  const state = {ruleset: 'tetris_friends', board: ['####......', '###...####', '####.#####'], active: 'T', hold: null, queue: ['O', 'S', 'Z']};
  const played = {piece: 'T', rotation: 'north', x: 7, y: 2, hold: false};
  const report = await client.explainMove({state, played, rank: 'S'});
  render(<main className="arcade" data-portal data-theme={theme} data-game="practice"><aside className="arcade-side">
    {panel([{number: 1, state, played, report}, ...game('oo').slice(1)])}</aside></main>);
  const texts = textContrasts(screen.getByRole('region', {name: 'Practice coach'}));
  for (const text of ['Game review', '1 blunder', 'Next mistake', '[', report.headline.text]) expect(texts.map(each => each.text)).toContain(text);
  expect(texts.filter(({ratio}) => !(ratio >= 4.5))).toEqual([]);
});

describe('a coach that stopped', () => {
  const stopped = (view, more) => <CoachPanel rank="BA" finished {...more}
    view={{unavailable: true, review: null, locks: 9, hint: null, guide: null, ...view}} />;

  it('keeps the review and offers to try again', () => {
    const onReview = vi.fn();
    render(stopped({review: game('omo')}, {onReview}));
    expect(screen.getByRole('status')).toHaveTextContent('The coach stopped. Review tries again.');
    press('ArrowRight');
    expect(piece()).toBe(3);
    fireEvent.click(button('Review'));
    expect(onReview).toHaveBeenCalledOnce();
  });

  it('offers nothing before the first piece', () => {
    render(stopped({locks: 0}));
    expect(screen.getByRole('status')).toHaveTextContent('Hints are unavailable in this browser.');
    expect(screen.queryByRole('button', {name: 'Review'})).toBeNull();
  });
});

it('keeps the keyboard on Review while it runs, and asks only once', () => {
  const onReview = vi.fn();
  const {rerender} = render(panel(null, {onReview}));
  button('Review').focus();
  rerender(<CoachPanel rank="BA" finished onReview={onReview} view={{review: null, reviewing: true, locks: 9, hint: null, guide: null}} />);
  expect(button('Reviewing…')).toHaveFocus();
  expect(button('Reviewing…')).toBeEnabled();
  expect(button('Reviewing…')).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(button('Reviewing…'));
  expect(onReview).not.toHaveBeenCalled();
});

it('puts what it finds into regions that were there before', () => {
  const {container, rerender} = render(panel(null));
  const [why, summary] = ['.coach-why', '.coach-review > div'].map(selector => container.querySelector(selector));
  for (const region of [why, summary]) {
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toBeEmptyDOMElement();
  }
  rerender(<CoachPanel rank="BA" finished view={{review: game('omb'), locks: 9, hint: null, guide: null, why: ['Because.']}} />);
  expect(why).toHaveTextContent('Your last pieceBecause.');
  expect(summary).toHaveTextContent('Game review1 blunder, 1 mistake');
});

it('does not start over when the rank that is on is picked again', () => {
  const onRank = vi.fn();
  show('omo', {onRank});
  fireEvent.click(button('B–A'));
  expect(onRank).not.toHaveBeenCalled();
  fireEvent.click(button('S'));
  expect(onRank).toHaveBeenCalledExactlyOnceWith('S');
});

it('says in which columns each move lands', () => {
  show('mo');
  expect(screen.getByRole('img', {name: 'Your O in columns 1 to 2'})).toBeInTheDocument();
  expect(screen.getByRole('img', {name: 'Best O in columns 5 to 6'})).toBeInTheDocument();
});
