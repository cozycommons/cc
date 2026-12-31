import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { STARTER_RECIPES } from '../src/core/recipeV1.ts';
import type { ColorfulBridge } from '../frontend/src/bridgeTypes.ts';
import { LocalCameraPanel } from '../frontend/src/components/LocalPanels.tsx';
import {
  formatCameraWbReadback,
  WebBlePanel,
  type CameraWbReadbackState,
} from '../frontend/src/components/WebBlePanel.tsx';

function makeBridge(cameraBaseUrl: string): ColorfulBridge {
  return {
    mode: 'local',
    localCapabilities: {
      cull: true,
      camera: true,
      cullBaseUrl: '/api/cull',
      cameraBaseUrl,
    },
    getSession: async () => ({ mode: 'local', signedIn: true, userId: 'local', role: 'local' }),
    listRecipes: async () => [],
    saveRecipe: async () => {
      throw new Error('unused');
    },
    deleteRecipe: async () => {},
    shareRecipe: async () => {
      throw new Error('unused');
    },
    revokeShare: async () => {},
    listRevisions: async () => [],
    loadSharedRecipe: async () => null,
  };
}

describe('LocalCameraPanel & WebBlePanel readback formatting', () => {
  it('displays Push endpoint matching targetEndpoint and data-agent-confirm', () => {
    const recipe = STARTER_RECIPES[0];
    const html = renderToStaticMarkup(
      React.createElement(LocalCameraPanel, {
        bridge: makeBridge('/api/camera'),
        recipe,
        onNotify: () => {},
      }),
    );

    expect(html).toContain('<td>Push endpoint</td><td>/api/camera/push</td>');
    expect(html).not.toContain('<td>Bridge endpoint</td>');

    const confirmMatch = html.match(/data-agent-confirm="([^"]+)"/);
    expect(confirmMatch).not.toBeNull();
    expect(confirmMatch?.[1]).toContain('(/api/camera/push)?');

    // Trailing slash on cameraBaseUrl is normalized identically in table and confirm text
    const trailingSlashHtml = renderToStaticMarkup(
      React.createElement(LocalCameraPanel, {
        bridge: makeBridge('/api/camera/'),
        recipe,
        onNotify: () => {},
      }),
    );
    expect(trailingSlashHtml).toContain('<td>Push endpoint</td><td>/api/camera/push</td>');
    expect(trailingSlashHtml).toContain('(/api/camera/push)?');

    // Missing cameraBaseUrl falls back to "local bridge" in both places
    const fallbackHtml = renderToStaticMarkup(
      React.createElement(LocalCameraPanel, {
        bridge: makeBridge(''),
        recipe,
        onNotify: () => {},
      }),
    );
    expect(fallbackHtml).toContain('<td>Push endpoint</td><td>local bridge</td>');
    expect(fallbackHtml).toContain('(local bridge)?');
  });

  it('distinguishes disconnected, refreshing, unavailable, and populated camera WB readback states', () => {
    const cases: readonly (readonly [CameraWbReadbackState, string])[] = [
      [{ kind: 'disconnected' }, 'Not connected'],
      [{ kind: 'refreshing' }, 'Refreshing…'],
      [{ kind: 'unavailable' }, 'Readback unavailable'],
      [{ kind: 'ready', value: 'Daylight (0x01)' }, 'Daylight (0x01)'],
    ];

    for (const [state, expected] of cases) {
      expect(formatCameraWbReadback(state)).toBe(expected);
    }

    // Disconnected initial render of WebBlePanel shows "Not connected"
    const initialHtml = renderToStaticMarkup(
      React.createElement(WebBlePanel, {
        recipe: STARTER_RECIPES[0],
        onNotify: () => {},
      }),
    );
    expect(initialHtml).toContain('<td>Camera WB Readback</td><td>Not connected</td>');
  });
});
