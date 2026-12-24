// jest-dom adds custom matchers for asserting on DOM nodes.
import '@testing-library/jest-dom/vitest';
import { configure } from '@testing-library/react';
import { afterEach, vi } from 'vitest';
import { invalidateDiceResources } from './dice/resourceCache.js';

// Lazy routes can exceed the 1000ms default when CI runs many projects together.
// Keep this below Vitest's testTimeout (10000ms) so RTL reports DOM diagnostics first.
configure({ asyncUtilTimeout: 4000 });

// Dice pages share a module-level read cache; keep tests independent.
afterEach(() => invalidateDiceResources());

class MockIntersectionObserver {
  constructor() {}
  observe() {}
  unobserve() {}
  disconnect() {}
}

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

if (!globalThis.IntersectionObserver) {
  globalThis.IntersectionObserver = MockIntersectionObserver;
}

if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = MockResizeObserver;
}

if (!globalThis.navigator.clipboard) {
  globalThis.navigator.clipboard = {
    writeText: vi.fn(),
  };
}

if (!globalThis.matchMedia) {
  globalThis.matchMedia = () => ({
    matches: false,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
}

if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = () => {};
}

if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

if (!Element.prototype.setPointerCapture) {
  Element.prototype.setPointerCapture = () => {};
}

if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}

if (!Element.prototype.getAnimations) {
  Element.prototype.getAnimations = () => [];
}

if (!HTMLElement.prototype.showPopover) {
  HTMLElement.prototype.showPopover = function () {};
}

if (!HTMLElement.prototype.hidePopover) {
  HTMLElement.prototype.hidePopover = function () {};
}

if (!globalThis.CSS) {
  globalThis.CSS = { supports: () => false };
} else if (typeof globalThis.CSS.supports !== 'function') {
  globalThis.CSS.supports = () => false;
}

if (typeof document !== 'undefined' && !document.getElementById('ui-sdk-jsdom-popover')) {
  const style = document.createElement('style');
  style.id = 'ui-sdk-jsdom-popover';
  style.textContent = '[popover] { display: block !important }';
  document.head.append(style);
}
