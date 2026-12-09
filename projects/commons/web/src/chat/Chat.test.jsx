import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPageAgent } from '@/components/ui/agent';
import Chat from './Chat.jsx';

const message = {
  id: 'm1',
  channel: 'general',
  text: 'Hello, Commons',
  author: { name: 'Jo' },
  by: { principal: 'jo', actor: 'jo' },
  createdAt: '2026-12-01T12:00:00Z',
  revision: 1,
};
let fetchBoard;
let save;
let deleted;

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  vi.stubGlobal('matchMedia', query => ({
    matches: query === '(min-width: 621px)',
    addEventListener() {},
    removeEventListener() {},
  }));
  save = null;
  deleted = false;
  fetchBoard = vi.fn(async (url, options) => {
    if (options.method === 'POST' && save) return save(url);
    if (url === '/board/me') return Response.json({ name: 'Jo', principal: 'jo', actor: 'jo' });
    if (url === '/board/channels?') return Response.json({ channels: [{ path: 'general' }] });
    if (url === '/board/events?last=100') return Response.json({ events: [{ message: { ...message, deleted } }] });
    if (url === '/board/messages/m1?limit=100') return Response.json({ message, replies: [] });
    if (url.startsWith('/board/threads?')) return Response.json({ threads: [], older: null });
    if (url.startsWith('/board/events?')) return new Promise(() => {});
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchBoard);
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('Cozy Chat shared controls', () => {
  it('names the dialog from its title and restores focus on Escape', async () => {
    const user = userEvent.setup();
    render(<Chat />);
    const opener = screen.getByRole('button', { name: 'Create channel' });
    await user.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Create a channel' });
    expect(dialog).toHaveAccessibleDescription('Choose a name for the new conversation.');
    expect(within(dialog).getByRole('textbox', { name: 'Channel name' })).toBeVisible();

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(opener).toHaveFocus();
    });
  });

  it('blocks dismissal while saving and returns to the heading after deleting', async () => {
    const user = userEvent.setup();
    let finish;
    save = () => new Promise(resolve => { finish = resolve; });
    render(<Chat />);
    const opener = await screen.findByRole('button', { name: 'Delete' });
    await user.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Delete message?' });
    const confirm = within(dialog).getByRole('button', { name: 'Delete message' });
    expect(confirm).toHaveAttribute('data-agent-confirm', 'Deletes this message from Cozy Chat');
    await user.click(confirm);
    await user.keyboard('{Escape}');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(dialog).toBeVisible();

    deleted = true;
    finish(Response.json({}));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(opener).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Activity' })).toHaveFocus();
    });
  });

  it('toggles mobile navigation and returns focus to the trigger on Escape', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    const user = userEvent.setup();
    render(<Chat />);
    const toggle = screen.getByRole('button', { name: 'Toggle navigation' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('navigation', { name: 'Chat' })).not.toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const navigation = screen.getByRole('navigation', { name: 'Chat' });
    within(navigation).getByRole('link', { name: 'Tasks' }).focus();
    await user.keyboard('{Escape}');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveFocus();
    expect(screen.queryByRole('navigation', { name: 'Chat' })).not.toBeInTheDocument();
  });

  it('renders actual navigation and thread links and follows them with the keyboard', async () => {
    const user = userEvent.setup();
    render(<Chat />);
    const activity = screen.getByRole('link', { name: 'Activity' });
    expect(activity).toHaveAttribute('href', '/');
    expect(activity).toHaveAttribute('aria-current', 'page');
    const thread = await screen.findByRole('link', { name: 'Open thread' });
    expect(thread.tagName).toBe('A');
    expect(thread).toHaveAttribute('href', '/?thread=m1');
    thread.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Thread' })).toHaveFocus());
    await user.click(screen.getByRole('button', { name: 'Close thread' }));
    await waitFor(() => expect(thread).toHaveFocus());

    const channel = await screen.findByRole('link', { name: 'general' });
    await user.click(channel);
    expect(window.location.search).toBe('?channel=general');
    expect(channel).toHaveAttribute('aria-current', 'page');
  });

  it('toggles post as task by its field label and submits a task', async () => {
    window.history.replaceState(null, '', '/?channel=general');
    const user = userEvent.setup();
    render(<Chat />);
    const checkbox = screen.getByRole('checkbox', { name: 'Post as task' });
    expect(checkbox).not.toBeChecked();
    await user.click(screen.getByText('Post as task'));
    expect(checkbox).toBeChecked();
    expect(checkbox).toHaveAttribute('data-checked');
    expect(JSON.stringify(await getPageAgent().snapshot())).toContain('Post as task');
    await user.type(screen.getByRole('textbox', { name: 'Message #general' }), 'Check the schedule');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(fetchBoard).toHaveBeenCalledWith('/board/tasks', expect.objectContaining({
      method: 'POST',
      body: expect.stringContaining('Check the schedule'),
    }));
    await waitFor(() => expect(checkbox).not.toBeChecked());
  });
});
