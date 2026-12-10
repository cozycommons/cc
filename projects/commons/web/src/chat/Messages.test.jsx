import React from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { Message } from './Messages.jsx';

const fence = (value, language = 'json-render') => [
  '```' + language, typeof value === 'string' ? value : JSON.stringify(value), '```',
].join('\n');
const textNode = content => ({ type: 'Text', props: { content } });
const card = (title = 'My card') => ({
  root: 'card',
  elements: {
    card: { type: 'Card', props: { title }, children: ['tabs'] },
    tabs: { type: 'Tabs', props: { tabs: [{ id: 'a', label: 'First' }, { id: 'b', label: 'Second' }] }, children: ['a', 'b'] },
    a: textNode('First panel'),
    b: textNode('Second panel'),
  },
});
const message = (text, id = 'm1') => ({
  id, text, author: { name: 'Jo' }, createdAt: '2026-12-01T12:00:00Z',
});

it('renders a fenced card and keeps interactions independent across messages', async () => {
  const user = userEvent.setup();
  render(<><Message message={message(fence(card()))} /><Message message={message(fence(card()), 'm2')} /></>);
  expect(await screen.findAllByText('My card')).toHaveLength(2);
  const [first, second] = screen.getAllByRole('article').map(article => within(article));
  await user.click(first.getByRole('tab', { name: 'Second' }));
  expect(first.getByText('Second panel')).toBeVisible();
  expect(second.getByText('First panel')).toBeVisible();
});

it('keeps invalid blocks, other fence languages and inline code as code', async () => {
  const { container } = render(<Message message={message([
    fence('{'), fence({ root: 'missing', elements: {} }),
    fence('const x = 1;', 'js'), fence(card(), 'json-render-extra'),
    'Keep `inline code`. <img src="https://example.test/no.png" />',
    '![Markdown image](https://example.test/image.png)',
  ].join('\n\n'))} />);
  expect(container.querySelectorAll('pre code')).toHaveLength(4);
  expect(screen.getByText('{').closest('pre')).toBeInTheDocument();
  expect(screen.getByText('const x = 1;')).toHaveClass('language-js');
  expect(screen.getByText('inline code').tagName).toBe('CODE');
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Markdown image' })).toHaveAttribute('href', 'https://example.test/image.png');
});

it('applies updates to edited content and restores code or rendered content on later edits', async () => {
  const { container, rerender } = render(<Message message={message(fence(card()))} />);
  expect(await screen.findByText('My card')).toBeVisible();
  rerender(<Message message={message(fence(card('Edited card')))} />);
  expect(await screen.findByText('Edited card')).toBeVisible();
  rerender(<Message message={message(fence('{broken'))} />);
  expect(container.querySelector('pre code')).toHaveTextContent('{broken');
  rerender(<Message message={message(fence(card()))} />);
  expect(await screen.findByText('My card')).toBeVisible();
});

it('counts only matching fences and leaves the sixth matching block as code', async () => {
  const blocks = Array.from({ length: 6 }, (_, index) => fence(card(`Card ${index + 1}`)));
  const { container } = render(<Message message={message([fence('ordinary', 'js'), ...blocks].join('\n\n'))} />);
  expect(await screen.findByText('Card 5')).toBeVisible();
  expect(screen.getAllByText(/^Card [1-5]$/)).toHaveLength(5);
  expect(screen.queryByText(/^Card 6$/)).not.toBeInTheDocument();
  expect(container.querySelectorAll('pre code.language-json-render')).toHaveLength(1);
  expect(container.querySelector('pre code.language-json-render')).toHaveTextContent('Card 6');
});
