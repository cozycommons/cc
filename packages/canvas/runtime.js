// Per-iframe Canvas Runtime Bridge.
// Activated ONLY when `?__canvas_fixture=<id>` is present in dev or VITE_CANVAS_MODE.
// Intercepts `window.fetch` inside this iframe so multiple artboards on the same origin
// run completely isolated fixtures with zero Service Worker cross-talk.

import { getFixture, getScreen, json } from './index.js';

let activeContext = null;

export function parseCanvasParams(search = typeof window !== 'undefined' ? window.location.search : '') {
  const params = new URLSearchParams(search);
  const fixtureId = params.get('__canvas_fixture');
  if (!fixtureId) return null;
  return {
    fixtureId,
    frameId: params.get('__canvas_frame') || '',
    screenId: params.get('__canvas_screen') || '',
    stateId: params.get('__canvas_state') || 'default',
  };
}

export function isCanvasFrame() {
  return activeContext !== null;
}

export function isTrustedCanvasOrigin(origin) {
  if (!origin || typeof window === 'undefined') return false;
  if (origin === window.location.origin) return true;
  if (origin === 'https://cozycommons.dev') return true;
  return /^https:\/\/[a-z0-9-]+\.cozycommons\.dev$/.test(origin);
}

function resolveParentOrigin() {
  if (typeof document !== 'undefined' && document.referrer) {
    try {
      const refOrigin = new URL(document.referrer).origin;
      if (isTrustedCanvasOrigin(refOrigin)) return refOrigin;
    } catch {
      // fall through
    }
  }
  return typeof window !== 'undefined' ? window.location.origin : '';
}

export function getCanvasAuth() {
  return activeContext?.fixture?.auth ?? null;
}

/**
 * Build a stable CSS selector for an element (prefers data-testid, id, aria-label, then short path).
 */
export function buildElementSelector(el) {
  if (!el || el.nodeType !== 1) return '';
  const testId = el.getAttribute('data-testid');
  if (testId) return `[data-testid="${CSS.escape ? CSS.escape(testId) : testId}"]`;
  if (el.id) return `#${CSS.escape ? CSS.escape(el.id) : el.id}`;
  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel && ariaLabel.length <= 64) {
    const escaped = ariaLabel.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const candidate = `${el.tagName.toLowerCase()}[aria-label="${escaped}"]`;
    if (el.ownerDocument?.querySelectorAll(candidate).length === 1) return candidate;
  }

  const parts = [];
  let cur = el;
  while (cur && cur.nodeType === 1 && cur.tagName !== 'HTML' && parts.length < 5) {
    const tag = cur.tagName.toLowerCase();
    if (cur.id) {
      parts.unshift(`#${CSS.escape ? CSS.escape(cur.id) : cur.id}`);
      break;
    }
    const parent = cur.parentElement;
    if (!parent) {
      parts.unshift(tag);
      break;
    }
    const siblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
    const segment = siblings.length > 1
      ? `${tag}:nth-of-type(${siblings.indexOf(cur) + 1})`
      : tag;
    parts.unshift(segment);
    if (tag === 'main' || tag === 'header' || tag === 'nav' || tag === 'section') break;
    cur = parent;
  }
  return parts.join(' > ');
}

function getReactComponentName(el) {
  if (!el) return null;
  const fiberKey = Object.keys(el).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
  let fiber = fiberKey ? el[fiberKey] : null;
  let hops = 0;
  while (fiber && hops < 20) {
    const type = fiber.type;
    const name = typeof type === 'function'
      ? (type.displayName || type.name)
      : typeof type === 'object' && type?.render
        ? (type.displayName || type.render.displayName || type.render.name)
        : null;
    if (name && !/^(Fragment|Suspense|Provider|Context|Router|Route|Routes|RenderedRoute|Link|LinkWithRef)$/.test(name)) {
      return name;
    }
    fiber = fiber.return;
    hops += 1;
  }
  return null;
}

export function captureElementAnchor(doc, x, y) {
  const el = doc.elementFromPoint(x, y);
  const w = Math.max(doc.documentElement.clientWidth, 1);
  const h = Math.max(doc.documentElement.scrollHeight, doc.documentElement.clientHeight, 1);
  const fallbackPct = { x: (x / w) * 100, y: (y / h) * 100 };
  if (!el || el === doc.documentElement || el === doc.body) {
    return { selector: '', tag: 'body', text: '', component: null, offsetPct: { x: 50, y: 50 }, fallbackPct };
  }
  const rect = el.getBoundingClientRect();
  const offsetPct = {
    x: rect.width > 0 ? Math.min(Math.max(((x - rect.left) / rect.width) * 100, 0), 100) : 50,
    y: rect.height > 0 ? Math.min(Math.max(((y - rect.top) / rect.height) * 100, 0), 100) : 50,
  };
  const rawText = (el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
  return {
    selector: buildElementSelector(el),
    tag: el.tagName.toLowerCase(),
    text: rawText.slice(0, 60),
    component: getReactComponentName(el),
    offsetPct,
    fallbackPct,
  };
}

/**
 * Create a fetch wrapper backed by a fixture's HTTP handlers.
 * Also exported for Vitest unit tests so one fixture powers both canvas and tests.
 */
export function createFixtureFetch(fixture, fallbackFetch = globalThis.fetch?.bind(globalThis)) {
  return async function canvasFetch(input, init = {}) {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input?.url || '';
    const method = (init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();

    let urlObj;
    try {
      urlObj = new URL(rawUrl, typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
    } catch {
      return fallbackFetch ? fallbackFetch(input, init) : json({ error: 'Invalid URL' }, { status: 400 });
    }

    // Never intercept Vite HMR, module assets, or static files
    if (
      urlObj.pathname.startsWith('/@') ||
      urlObj.pathname.startsWith('/src/') ||
      urlObj.pathname.startsWith('/node_modules/') ||
      urlObj.pathname.startsWith('/assets/')
    ) {
      return fallbackFetch(input, init);
    }

    for (const handler of fixture.handlers || []) {
      const params = handler.match(method, urlObj);
      if (params) {
        const request = input instanceof Request ? input : new Request(urlObj.toString(), { method, ...init });
        const result = await handler.resolver({ request, params, url: urlObj });
        return result instanceof Response ? result : json(result);
      }
    }

    // Fall back to real fetch for same-origin static assets, otherwise return clean 404 JSON
    const isApiPath = urlObj.pathname.startsWith('/dice') || urlObj.pathname.startsWith('/api/') || urlObj.pathname.startsWith('/workout/');
    if (urlObj.origin === (typeof window !== 'undefined' ? window.location.origin : '') && !isApiPath) {
      return fallbackFetch(input, init);
    }

    return json(
      { detail: `Canvas fixture "${fixture.id}" has no handler for ${method} ${urlObj.pathname}` },
      { status: 404 },
    );
  };
}

/**
 * Bootstrap the canvas runtime inside an artboard iframe before React mounts.
 * Returns true if running inside a canvas artboard.
 */
export function initCanvasFrameRuntime({ fixtureOnly = false } = {}) {
  if (typeof window === 'undefined') return false;
  const params = parseCanvasParams(window.location.search);
  if (!params) return false;

  const fixture = getFixture(params.fixtureId);
  if (!fixture) {
    console.warn(`[cozy-canvas] Unknown fixture "${params.fixtureId}"`);
    return false;
  }

  activeContext = { ...params, fixture };

  // Optional localStorage seeding for this fixture
  if (fixture.storage) {
    for (const [k, v] of Object.entries(fixture.storage)) {
      try {
        window.localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
      } catch {
        // ignore storage errors in restricted iframes
      }
    }
  }

  // Install isolated per-iframe fetch interceptor
  const nativeFetch = window.fetch.bind(window);
  const blockedFetch = () => json({ detail: 'Request unavailable in Canvas preview' }, { status: 404 });
  window.fetch = createFixtureFetch(fixture, fixtureOnly ? blockedFetch : nativeFetch);

  const parentOrigin = resolveParentOrigin();

  // Prevent min-h-screen / 100vh feedback loops when the parent auto-sizes this iframe.
  const styleEl = document.createElement('style');
  styleEl.textContent = 'html, body, #root, .min-h-screen { min-height: 0 !important; } body { overflow: hidden !important; }';
  document.head?.appendChild(styleEl);

  // Report unclipped content height to parent CanvasHost (throttled + loop-safe)
  let lastReported = 0;
  let resizeTimer = null;
  const reportHeight = () => {
    const root = document.getElementById('root');
    if (!root) return;
    const content = root.firstElementChild || root;
    const raw = Math.ceil(content.getBoundingClientRect().height || root.scrollHeight || 320);
    const height = Math.min(Math.max(raw, 320), 2200);
    if (Math.abs(height - lastReported) < 8) return;
    lastReported = height;
    window.parent?.postMessage(
      { type: 'cozy-canvas:resize', frameId: params.frameId, height },
      parentOrigin,
    );
  };

  const scheduleReport = () => {
    if (resizeTimer) return;
    resizeTimer = window.setTimeout(() => {
      resizeTimer = null;
      reportHeight();
    }, 180);
  };

  const attachObservers = () => {
    const target = document.getElementById('root') || document.body;
    if (!target) return;
    const ro = new ResizeObserver(() => scheduleReport());
    ro.observe(target);
    scheduleReport();
    // Run optional `play(doc)` interaction step for same-URL UI states
    const screen = getScreen(params.screenId);
    const stateDef = screen?.states?.[params.stateId];
    if (typeof stateDef?.play === 'function') {
      let attempts = 0;
      const runPlay = async () => {
        attempts += 1;
        try {
          const done = await stateDef.play(document, window);
          if (done === false && attempts < 15) {
            window.setTimeout(runPlay, 200);
          } else {
            window.setTimeout(reportHeight, 150);
          }
        } catch {
          if (attempts < 15) window.setTimeout(runPlay, 200);
        }
      };
      window.setTimeout(runPlay, 350);
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', attachObservers, { once: true });
  } else {
    window.setTimeout(attachObservers, 0);
  }

  // Forward wheel/pinch events so panning & zooming works seamlessly even while hovering
  // over live interactive iframes (no "Interact" toggle required!).
  window.addEventListener(
    'wheel',
    (e) => {
      const wantsZoom = e.ctrlKey || e.metaKey;
      const isScrollable = document.documentElement.scrollHeight > window.innerHeight + 8;
      if (wantsZoom || !isScrollable) {
        e.preventDefault();
        window.parent?.postMessage(
          {
            type: 'cozy-canvas:wheel',
            frameId: params.frameId,
            deltaX: e.deltaX,
            deltaY: e.deltaY,
            ctrlKey: e.ctrlKey,
            metaKey: e.metaKey,
            clientX: e.clientX,
            clientY: e.clientY,
          },
          parentOrigin,
        );
      }
    },
    { passive: false },
  );

  // Forward Figma tool shortcuts (Space hold, V, H, C, Escape) when not typing in a field.
  const isTyping = (target) => {
    const tag = target?.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable;
  };
  window.addEventListener('keydown', (e) => {
    if (isTyping(e.target)) return;
    if (e.code === 'Space' || e.key === 'Escape' || (!e.metaKey && !e.ctrlKey && /^[vhcVHC]$/.test(e.key))) {
      if (e.code === 'Space') e.preventDefault();
      window.parent?.postMessage(
        { type: 'cozy-canvas:keydown', code: e.code, key: e.key, shiftKey: e.shiftKey },
        parentOrigin,
      );
    }
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') {
      window.parent?.postMessage({ type: 'cozy-canvas:keyup', code: e.code, key: e.key }, parentOrigin);
    }
  });

  // Track SPA route changes so the parent can show when an artboard drifted from its intended route.
  const reportRoute = () => {
    window.parent?.postMessage(
      { type: 'cozy-canvas:route', frameId: params.frameId, pathname: window.location.pathname },
      parentOrigin,
    );
  };
  const origPush = window.history.pushState.bind(window.history);
  const origReplace = window.history.replaceState.bind(window.history);
  window.history.pushState = (...args) => { origPush(...args); reportRoute(); };
  window.history.replaceState = (...args) => { origReplace(...args); reportRoute(); };
  window.addEventListener('popstate', reportRoute);
  reportRoute();

  // DOM-anchored comment picking + live re-anchoring on layout/DOM changes.
  let trackedPins = [];
  const resolvePinRects = () => {
    if (!trackedPins.length) return;
    const positions = [];
    for (const pin of trackedPins) {
      if (!pin || typeof pin.id !== 'string') continue;
      const sel = pin.anchor?.selector;
      if (!sel) {
        positions.push({ id: pin.id, attached: false });
        continue;
      }
      let target = null;
      try {
        target = document.querySelector(sel);
      } catch {
        target = null;
      }
      if (!target) {
        positions.push({ id: pin.id, attached: false });
        continue;
      }
      const rect = target.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        positions.push({ id: pin.id, attached: false });
        continue;
      }
      const ox = pin.anchor?.offsetPct?.x ?? 50;
      const oy = pin.anchor?.offsetPct?.y ?? 50;
      positions.push({
        id: pin.id,
        attached: true,
        xPx: rect.left + (rect.width * ox) / 100,
        yPx: rect.top + (rect.height * oy) / 100,
      });
    }
    window.parent?.postMessage(
      { type: 'cozy-canvas:pin-rects', frameId: params.frameId, positions },
      parentOrigin,
    );
  };

  window.addEventListener('message', (event) => {
    if (!isTrustedCanvasOrigin(event.origin)) return;
    const data = event.data;
    if (!data?.type || data.frameId !== params.frameId) return;
    if (data.type === 'cozy-canvas:pick') {
      const anchor = captureElementAnchor(document, data.x, data.y);
      window.parent?.postMessage(
        { type: 'cozy-canvas:picked', frameId: params.frameId, requestId: data.requestId, anchor },
        event.origin,
      );
    } else if (data.type === 'cozy-canvas:sync-pins') {
      trackedPins = Array.isArray(data.pins) ? data.pins : [];
      resolvePinRects();
    }
  });

  // Re-resolve anchored pins whenever DOM/layout shifts
  window.setInterval(resolvePinRects, 800);

  return true;
}
