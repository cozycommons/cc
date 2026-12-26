import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach } from 'vitest';
import { closeTab, newTab, testAccountSwitch } from './testAccountSwitch.jsx';

// Pages run with the real Supabase client and session hooks here; their own tests replace those.
beforeEach(newTab);
afterEach(async () => { cleanup(); await closeTab(); });

const game = (id) => `${id} bubbles`;
testAccountSwitch('Cozy Kids', {
  path: '/arcade/kids',
  load: () => import('../arcade/KidsArcade.jsx'),
  owned: game,
  answer: (path, id) => ({
    '/arcade/package': { games: [{ id: `${id}-game`, title: game(id), kind: 'web_bundle', group: 'Kids' }] },
    '/arcade/guest/catalog': { games: [] },
  })[path],
});

testAccountSwitch('Your saves', {
  path: '/arcade/saves',
  load: () => import('../arcade/ArcadeSaves.jsx'),
  owned: (id) => `${id} cartridge`,
  answer: (path, id) => ({
    '/arcade/vault': { fridge: true, devices: [], games: [{ id: 7, name: `${id} cartridge`, platform: 'Game Boy Advance', available: true, uploaded: true, saved_at: null, play_ms: 0, held: 0 }] },
    '/arcade/package': { games: [] },
  })[path],
});

testAccountSwitch('Cozy Fridge', {
  path: '/fridge',
  load: () => import('../fridge/FridgeLibrary.jsx'),
  owned: (id) => `${id} lessons`,
  answer: (path, id) => ({
    '/fridge/library': { items: [{ library_id: `L-${id}`, label: `${id} lessons`, kind: 'media', entry: '', member_count: 1, bytes: 1024, published_at: '2026-12-01T00:00:00Z' }] },
    '/fridge/cache': { used_bytes: 0, reserved_bytes: 0, cap_bytes: 1024, pinned_bytes: 0, items: [] },
  })[path],
});

testAccountSwitch('Smart Home', {
  path: '/smart-home/simulator?mode=live',
  load: () => import('../smart-home/SmartHomeSimulator.jsx'),
  owned: (id) => `${id} house`,
  answer: (path, id) => (path === '/smart-home/state' ? { profile: { name: `${id} house`, layout: { rooms: [] }, device_pins: {} }, snapshot: null } : undefined),
});
