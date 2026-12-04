import React from 'react';
import {render, screen, cleanup} from '@testing-library/react';
import {afterEach, it, expect, vi} from 'vitest';
import TouchControls from './TouchControls';

afterEach(cleanup);

const ALL = Object.fromEntries(['left', 'soft', 'right', 'hold', 'hard', 'ccw', 'cw'].map(action => [action, {}]));

it('names all seven pad buttons and draws the glyphs at 32px', () => {
  render(<TouchControls targets={ALL} onInput={vi.fn()}/>);
  const names = ['Move left', 'Soft drop', 'Move right', 'Hold', 'Hard drop', 'Rotate left', 'Rotate right'];
  expect(screen.getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(names);
  for (const name of names.filter(name => name !== 'Hold')) {
    const glyph = screen.getByRole('button', {name}).querySelector('svg');
    expect(glyph).toHaveAttribute('width', '32');
    expect(glyph).toHaveAttribute('aria-hidden', 'true');
  }
  expect(screen.getByRole('button', {name: 'Hold'})).toHaveTextContent('HOLD');
});

it('draws hard drop differently from soft drop, on the action pad', () => {
  render(<TouchControls targets={ALL} onInput={vi.fn()}/>);
  const soft = screen.getByRole('button', {name: 'Soft drop'});
  const hard = screen.getByRole('button', {name: 'Hard drop'});
  expect(hard.querySelector('path').getAttribute('d')).not.toBe(soft.querySelector('path').getAttribute('d'));
  expect(soft.closest('.arcade-pad--movement')).not.toBeNull();
  expect(hard.closest('.arcade-pad--actions')).not.toBeNull();
});

it('shows only the actions the game exposes', () => {
  render(<TouchControls targets={{left: {}, hard: {}}} onInput={vi.fn()}/>);
  expect(screen.getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(['Move left', 'Hard drop']);
});
