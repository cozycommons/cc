import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import McpViewApp from './McpViewApp.jsx';

const { bridge, stopResize } = vi.hoisted(() => {
  const stopResize = vi.fn();
  const bridge = {
    connect: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    getHostContext: vi.fn(() => ({ theme: 'dark' })),
    setupSizeChangedNotifications: vi.fn(() => stopResize),
  };
  return { bridge, stopResize };
});
vi.mock('@modelcontextprotocol/ext-apps', () => ({
  App: class {
    constructor() {
      return bridge;
    }
  },
}));

const spec = content => ({
  root: 'text',
  elements: { text: { type: 'Text', props: { content } } },
});

describe('MCP view', () => {
  beforeEach(() => vi.clearAllMocks());

  it('listens before connecting and replaces the view with each result', async () => {
    bridge.connect.mockImplementationOnce(async () => {
      expect(bridge.onerror).toBeTypeOf('function');
      expect(bridge.onhostcontextchanged).toBeTypeOf('function');
      bridge.ontoolresult({ structuredContent: { spec: spec('First result') } });
    });
    render(<McpViewApp />);
    expect(await screen.findByText('First result')).toBeVisible();
    expect(screen.getByRole('main')).toHaveAttribute('data-theme', 'dark');
    act(() => bridge.onhostcontextchanged({ theme: 'light' }));
    expect(screen.getByRole('main')).toHaveAttribute('data-theme', 'light');
    act(() => bridge.ontoolresult({ structuredContent: { spec: spec('Second result') } }));
    expect(screen.getByText('Second result')).toBeVisible();
    expect(screen.queryByText('First result')).toBeNull();
  });

  it('shows a validation error and only accepts text when spec is absent', async () => {
    render(<McpViewApp />);
    expect(screen.getByRole('status')).toHaveTextContent('Waiting');
    const content = [{ type: 'text', text: JSON.stringify(spec('JSON fallback')) }];
    await act(() => bridge.ontoolresult({ structuredContent: { spec: null }, content }));
    expect(screen.getByRole('alert')).toHaveTextContent('could not be displayed');
    expect(screen.queryByText('JSON fallback')).toBeNull();
    act(() => bridge.ontoolresult({ content }));
    expect(screen.getByText('JSON fallback')).toBeVisible();
    act(() => bridge.ontoolresult({ isError: true, content }));
    expect(screen.getByRole('alert')).toBeVisible();
  });

  it('clears handlers and closes the bridge on unmount', async () => {
    const { unmount } = render(<McpViewApp />);
    await act(async () => {});
    unmount();
    expect(bridge.ontoolresult).toBeUndefined();
    expect(bridge.onerror).toBeUndefined();
    expect(bridge.onhostcontextchanged).toBeUndefined();
    expect(stopResize).toHaveBeenCalledOnce();
    expect(bridge.close).toHaveBeenCalledOnce();
  });

  it('shows a connection error without exposing SDK error details', async () => {
    bridge.connect.mockRejectedValueOnce(new Error('private details'));
    render(<McpViewApp />);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not connect');
    expect(screen.queryByText('private details')).toBeNull();
  });
});
