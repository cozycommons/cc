import { createRequire } from 'node:module';
import { afterEach, vi } from 'vitest';

// Files marked `@vitest-environment node` test plain logic and need none of this.
if (typeof document !== 'undefined') {
  // jest-dom adds custom matchers for asserting on DOM nodes.
  await import('@testing-library/jest-dom/vitest');
  const { configure } = await import('@testing-library/react');
  const { invalidateDiceResources } = await import('./dice/resourceCache.js');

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

  if (!document.getElementById('ui-sdk-jsdom-popover')) {
    const style = document.createElement('style');
    style.id = 'ui-sdk-jsdom-popover';
    style.textContent = '[popover] { display: block !important }';
    document.head.append(style);
  }

  // getByRole asks for the computed style of every candidate and its ancestors, but only reads `display` and
  // `visibility`. jsdom resolves all other properties up front, which was the largest cost in page tests. Resolve these
  // two with jsdom's own resolver, and the full style only when a test reads something else.
  let getResolvedValue;
  let implForWrapper;
  try {
    const requireJsdom = createRequire(import.meta.url);
    ({ getResolvedValue } = requireJsdom('jsdom/lib/jsdom/living/helpers/style-rules.js'));
    ({ implForWrapper } = requireJsdom('jsdom/lib/jsdom/living/generated/utils.js'));
  } catch {
    // Fall back to jsdom's built-in getComputedStyle if internal module paths change.
  }
  if (typeof getResolvedValue === 'function' && typeof implForWrapper === 'function') {
    const fullComputedStyle = window.getComputedStyle;
    window.getComputedStyle = (element, pseudoElement) => {
      const node = !pseudoElement && element instanceof window.Element ? implForWrapper(element) : null;
      if (!node) return fullComputedStyle(element, pseudoElement);
      let style;
      const full = () => (style ??= fullComputedStyle(element));
      const read = (property) => (
        property === 'display' || property === 'visibility' ? getResolvedValue(node, property) : full().getPropertyValue(property)
      );
      return new Proxy({}, {
        get(_, name) {
          if (name === 'display' || name === 'visibility') return read(name);
          if (name === 'getPropertyValue') return read;
          const value = full()[name];
          return typeof value === 'function' ? value.bind(full()) : value;
        },
        has(_, name) { return name in full(); },
        getPrototypeOf() { return Reflect.getPrototypeOf(full()); },
      });
    };
  }
}
