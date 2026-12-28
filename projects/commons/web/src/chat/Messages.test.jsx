import React from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { Composer, Message } from './Messages.jsx';

afterEach(() => vi.unstubAllGlobals());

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

it('previews raster attachments through the authenticated route and leaves SVG as download only', async () => {
  const createObjectURL = vi.fn(() => 'blob:synthetic-preview');
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  vi.stubGlobal('IntersectionObserver', undefined);
  const fetchChat = vi.fn(async () => new Response('synthetic', { headers: { 'content-type': 'image/png' } }));
  vi.stubGlobal('fetch', fetchChat);
  const { unmount } = render(<Message message={{ ...message('Files'), attachments: [
    { id: 'png', name: 'screenshot.png', type: 'image/png' },
    { id: 'svg', name: 'diagram.svg', type: 'image/svg+xml' },
  ] }} />);
  expect(await screen.findByRole('img', { name: 'screenshot.png' })).toHaveAttribute('src', 'blob:synthetic-preview');
  expect(fetchChat).toHaveBeenCalledTimes(1);
  expect(fetchChat).toHaveBeenCalledWith('/chat/attachments/png', expect.objectContaining({
    headers: expect.any(Headers), method: 'GET',
  }));
  expect(fetchChat.mock.calls[0][1].headers.get('x-chat-request')).toBe('1');
  expect(screen.queryByRole('img', { name: 'diagram.svg' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Download diagram.svg' })).toBeVisible();
  unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:synthetic-preview');
});

it('uploads a selected file and sends it as a reply without a caption', async () => {
  const user = userEvent.setup();
  const onPosted = vi.fn();
  const fetchChat = vi.fn(async url => Response.json(url === '/chat/attachments' ? { attachment: { id: 'file-1' } } : {}));
  vi.stubGlobal('fetch', fetchChat);
  const { container } = render(<Composer target={{ re: 'm1' }} label="Reply in thread" onPosted={onPosted} />);
  expect(screen.getByRole('button', { name: 'Attach files' })).toBeVisible();
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  await user.upload(container.querySelector('input[type=file]'), file);
  expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Reply' }));
  expect(fetchChat).toHaveBeenCalledWith('/chat/attachments', expect.objectContaining({ method: 'POST', body: file }));
  expect(fetchChat).toHaveBeenCalledWith('/chat/messages', expect.objectContaining({ method: 'POST' }));
  expect(JSON.parse(fetchChat.mock.calls[1][1].body)).toMatchObject({ re: 'm1', text: '', attachments: ['file-1'] });
  expect(onPosted).toHaveBeenCalledOnce();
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
