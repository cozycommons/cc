import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import McpViewApp, { createQuietTransport } from './McpViewApp.jsx';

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
    bridge.connect.mockImplementationOnce(async transport => {
      expect(transport).toBeDefined();
      expect(bridge.onerror).toBeTypeOf('function');
      expect(bridge.onhostcontextchanged).toBeTypeOf('function');
      expect(bridge.ontoolcancelled).toBeTypeOf('function');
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

  it('handles cancellation before a result and after a rendered view', async () => {
    render(<McpViewApp />);
    expect(screen.getByRole('status')).toHaveTextContent('Waiting');
    act(() => bridge.ontoolcancelled({ reason: 'user cancelled' }));
    expect(screen.getByRole('status')).toHaveTextContent('cancelled');

    act(() => bridge.ontoolresult({ structuredContent: { spec: spec('Shown view') } }));
    expect(screen.getByText('Shown view')).toBeVisible();
    act(() => bridge.ontoolcancelled({ reason: 'user cancelled' }));
    expect(screen.getByRole('status')).toHaveTextContent('cancelled');
    expect(screen.queryByText('Shown view')).toBeNull();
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
    expect(bridge.ontoolcancelled).toBeUndefined();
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

  it('delivers valid and invalid JSON-RPC messages without logging payloads to console', async () => {
    const marker = 'PRIVATE_MARKER_DO_NOT_LOG';
    const spies = ['debug', 'log', 'info', 'warn', 'error'].map(level => vi.spyOn(console, level).mockImplementation(() => {}));
    const target = { postMessage: vi.fn() };
    const transport = createQuietTransport(target, window);
    const received = [];
    const errors = [];
    transport.onmessage = msg => received.push(msg);
    transport.onerror = err => errors.push(err);
    await transport.start();
    try {
      const validPayload = {
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: { structuredContent: { spec: spec(marker) } },
      };
      window.dispatchEvent(new MessageEvent('message', { data: validPayload, source: window }));
      expect(received).toEqual([validPayload]);

      window.dispatchEvent(new MessageEvent('message', { data: { jsonrpc: '2.0', broken: marker }, source: window }));
      expect(errors).toHaveLength(1);
      expect(errors[0].message).not.toContain(marker);

      await transport.send({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: { marker } });
      expect(target.postMessage).toHaveBeenCalledOnce();

      for (const spy of spies) {
        const logged = JSON.stringify(spy.mock.calls);
        expect(logged).not.toContain(marker);
      }
    } finally {
      await transport.close();
      spies.forEach(spy => spy.mockRestore());
    }
  });
});
