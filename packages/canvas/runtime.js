// Per-iframe Canvas Runtime Bridge.
// Activated ONLY when `?__canvas_fixture=<id>` is present in dev or VITE_CANVAS_MODE.
// Intercepts `window.fetch` inside this iframe so multiple artboards on the same origin
// run completely isolated fixtures with zero Service Worker cross-talk.

import { getFixture, getScreen, json } from './index.js';

const DEFAULT_VIEWPORT_HEIGHT = 844;
const MAX_FRAME_HEIGHT = 2400;
const STATIC_ASSET_RE = /\.(svg|png|jpe?g|webp|gif|ico|woff2?|ttf|otf|css|m?js|map)$/i;

let activeContext = null;

export function parseCanvasParams(search = typeof window !== 'undefined' ? window.location.search : '') {
  const params = new URLSearchParams(search);
  const fixtureId = params.get('__canvas_fixture');
  if (!fixtureId) return null;
  const rawVh = Number(params.get('__canvas_vh'));
  const viewportHeight = Number.isFinite(rawVh) && rawVh >= 320 && rawVh <= MAX_FRAME_HEIGHT
    ? Math.round(rawVh)
    : null;
  const heightMode = params.get('__canvas_height_mode') === 'viewport' ? 'viewport' : 'full';
  return {
    fixtureId,
    frameId: params.get('__canvas_frame') || '',
    screenId: params.get('__canvas_screen') || '',
    stateId: params.get('__canvas_state') || 'default',
    viewportHeight,
    heightMode,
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
 * Pin `Date.now()` and zero-arg `new Date()` inside this iframe so fixture
 * clocks and relative timestamps ("45m ago", live timers, upcoming events)
 * stay true-to-life indefinitely instead of drifting over days/months.
 * Ticks forward naturally from `nowValue` so live interactions remain responsive.
 */
export function installFixtureClock(nowValue, targetGlobal = globalThis) {
  if (nowValue === null || nowValue === undefined) return () => {};
  const NativeDate = targetGlobal.Date;
  if (typeof NativeDate !== 'function') return () => {};

  const baseMs = nowValue instanceof NativeDate
    ? nowValue.getTime()
    : typeof nowValue === 'number'
      ? nowValue
      : NativeDate.parse(String(nowValue));
  if (!Number.isFinite(baseMs)) return () => {};

  const bootRealMs = NativeDate.now();
  const currentMs = () => baseMs + Math.max(0, NativeDate.now() - bootRealMs);

  const ProxiedDate = new Proxy(NativeDate, {
    construct(Target, args, newTarget) {
      const ctorTarget = newTarget === ProxiedDate ? Target : newTarget;
      if (args.length === 0) {
        return Reflect.construct(Target, [currentMs()], ctorTarget);
      }
      return Reflect.construct(Target, args, ctorTarget);
    },
    apply() {
      return new NativeDate(currentMs()).toString();
    },
    get(Target, prop) {
      if (prop === 'now') return currentMs;
      const value = Reflect.get(Target, prop, Target);
      return typeof value === 'function' ? value.bind(Target) : value;
    },
  });

  targetGlobal.Date = ProxiedDate;
  return () => {
    targetGlobal.Date = NativeDate;
  };
}

/**
 * Detect viewport-locked app shells (e.g. `height: 100dvh; overflow: hidden`),
 * which intentionally fill the device viewport and manage scrolling internally.
 */
export function isViewportLocked(doc, win) {
  const root = doc?.getElementById?.('root');
  if (!root || !win?.getComputedStyle) return false;
  const winH = win.innerHeight || 0;
  if (winH < 200) return false;

  let cur = root;
  for (let depth = 0; depth < 4 && cur; depth += 1) {
    if (cur !== root) {
      const style = win.getComputedStyle(cur);
      const clipsY = style.overflowY === 'hidden' || style.overflowY === 'clip';
      const rect = cur.getBoundingClientRect();
      if (clipsY && cur.childElementCount > 0 && rect.height >= winH - 4 && rect.height <= winH + 4) {
        return true;
      }
    }
    const elementChildren = Array.from(cur.children || []).filter(
      (child) => !/^(SCRIPT|STYLE|LINK|META)$/.test(child.tagName),
    );
    if (elementChildren.length !== 1) break;
    cur = elementChildren[0];
  }
  return false;
}

/**
 * Measure the natural content height of `#root` without ever shrinking below
 * the nominal device viewport height (`baseVh`). Handles React Fragments,
 * multi-child roots, and viewport-locked `100dvh` app shells cleanly.
 */
export function measureContentHeight(doc, win, baseVh = DEFAULT_VIEWPORT_HEIGHT) {
  const root = doc?.getElementById?.('root');
  if (!root || root.childElementCount === 0) return null;

  if (isViewportLocked(doc, win)) {
    return baseVh;
  }

  const scrollY = win?.scrollY || 0;
  let maxBottom = 0;
  for (const child of Array.from(root.children)) {
    if (/^(SCRIPT|STYLE|LINK|META)$/.test(child.tagName)) continue;
    const style = win?.getComputedStyle?.(child);
    if (style?.display === 'none' || style?.position === 'fixed') continue;
    const rect = child.getBoundingClientRect();
    if (rect.height > 0) {
      maxBottom = Math.max(maxBottom, rect.bottom + scrollY);
    }
  }

  const rootRectH = root.getBoundingClientRect().height || 0;
  const rootScrollH = root.scrollHeight || 0;
  const raw = Math.ceil(Math.max(maxBottom, rootRectH, rootScrollH));
  if (raw <= 0) return null;
  return Math.min(Math.max(raw, baseVh), MAX_FRAME_HEIGHT);
}

/**
 * Check if `startEl` or an ancestor can scroll further in the wheel direction,
 * so horizontal rails and scrollable drawers still work while hovering an artboard.
 */
export function canElementScroll(startEl, deltaX, deltaY, doc, allowDocumentScroll = false) {
  const win = doc?.defaultView;
  if (!startEl || !win?.getComputedStyle) return false;
  const primaryVertical = Math.abs(deltaY) >= Math.abs(deltaX);
  const scrollingEl = doc.scrollingElement || doc.documentElement;

  let cur = startEl.nodeType === 1 ? startEl : startEl.parentElement;
  while (cur) {
    const isDocEl = cur === scrollingEl || cur === doc.body || cur === doc.documentElement;
    if (isDocEl && !allowDocumentScroll) break;

    const style = win.getComputedStyle(cur);
    if (primaryVertical && deltaY !== 0) {
      const scrollable = isDocEl
        ? allowDocumentScroll
        : style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay';
      if (scrollable && cur.scrollHeight > cur.clientHeight + 2) {
        if (deltaY > 0 && cur.scrollTop + cur.clientHeight < cur.scrollHeight - 1) return true;
        if (deltaY < 0 && cur.scrollTop > 1) return true;
      }
    } else if (!primaryVertical && deltaX !== 0) {
      const scrollable = isDocEl
        ? allowDocumentScroll
        : style.overflowX === 'auto' || style.overflowX === 'scroll' || style.overflowX === 'overlay';
      if (scrollable && cur.scrollWidth > cur.clientWidth + 2) {
        if (deltaX > 0 && cur.scrollLeft + cur.clientWidth < cur.scrollWidth - 1) return true;
        if (deltaX < 0 && cur.scrollLeft > 1) return true;
      }
    }

    if (isDocEl) break;
    cur = cur.parentElement;
  }
  return false;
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
  const warned = new Set();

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
      urlObj.pathname.startsWith('/assets/') ||
      urlObj.pathname.startsWith('/__vite') ||
      STATIC_ASSET_RE.test(urlObj.pathname)
    ) {
      return fallbackFetch ? fallbackFetch(input, init) : json({ error: 'Static asset unavailable' }, { status: 404 });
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
      return fallbackFetch ? fallbackFetch(input, init) : json({ error: 'Not found' }, { status: 404 });
    }

    const warnKey = `${method} ${urlObj.pathname}`;
    if (!warned.has(warnKey)) {
      warned.add(warnKey);
      console.warn(`[cozy-canvas] Unhandled request ${warnKey} in fixture "${fixture.id}"`);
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

  // Deterministic clock for fixture timestamps / live timers
  if (fixture.now !== null && fixture.now !== undefined) {
    installFixtureClock(fixture.now, window);
  }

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

  let currentHeightMode = params.heightMode;
  let baseVh = params.viewportHeight || Math.max(window.innerHeight || 0, DEFAULT_VIEWPORT_HEIGHT);

  const styleEl = document.createElement('style');
  styleEl.setAttribute('data-cozy-canvas-runtime', 'true');
  const applyFrameStyle = () => {
    if (currentHeightMode === 'viewport') {
      // Viewport mode: leave layout and native scrolling completely untouched.
      styleEl.textContent = '';
    } else {
      // Full-height mode: preserve true device viewport floor via --cc-vh instead of
      // collapsing min-h-screen to 0 or setting body { overflow: hidden }.
      styleEl.textContent = [
        `:root { --cc-vh: ${baseVh}px; }`,
        '.min-h-screen { min-height: var(--cc-vh) !important; }',
        'html, body { scrollbar-width: none; }',
        'html::-webkit-scrollbar, body::-webkit-scrollbar { display: none; }',
      ].join('\n');
    }
  };
  applyFrameStyle();
  document.head?.appendChild(styleEl);

  // Report unclipped content height to parent CanvasHost (throttled + loop-safe)
  let lastReported = 0;
  let lastWinHeight = window.innerHeight || baseVh;
  let loopHits = 0;
  let loopLocked = false;
  let resizeTimer = null;

  const postHeight = (height) => {
    if (Math.abs(height - lastReported) < 8) return;
    lastReported = height;
    lastWinHeight = window.innerHeight || baseVh;
    window.parent?.postMessage(
      { type: 'cozy-canvas:resize', frameId: params.frameId, height },
      parentOrigin,
    );
  };

  const reportHeight = () => {
    if (currentHeightMode === 'viewport') return;
    if (loopLocked) return;

    const next = measureContentHeight(document, window, baseVh);
    if (next === null) return;

    // Detect 100vh + sibling runaway feedback loops (measured height tracks iframe growth 1:1)
    const curWinH = window.innerHeight || baseVh;
    const iframeDelta = curWinH - lastWinHeight;
    if (lastReported > baseVh && iframeDelta >= 8 && next > lastReported) {
      const contentDelta = next - lastReported;
      if (Math.abs(contentDelta - iframeDelta) <= 8) {
        loopHits += 1;
        if (loopHits >= 2) {
          loopLocked = true;
          postHeight(baseVh);
          return;
        }
      } else {
        loopHits = 0;
      }
    }

    postHeight(next);
  };

  const scheduleReport = () => {
    if (currentHeightMode === 'viewport') return;
    if (resizeTimer) return;
    resizeTimer = window.setTimeout(() => {
      resizeTimer = null;
      reportHeight();
    }, 180);
  };

  const attachObservers = () => {
    if (!styleEl.isConnected && document.head) {
      document.head.appendChild(styleEl);
    }
    const target = document.getElementById('root') || document.body;
    if (!target) return;

    const ro = new ResizeObserver(() => scheduleReport());
    ro.observe(target);

    // Watch DOM changes so Suspense resolution, drawers, and lazy content trigger re-measurement
    // and optional `play(doc, win)` steps execute as soon as their target element mounts.
    const screen = getScreen(params.screenId);
    const stateDef = screen?.states?.[params.stateId];
    const hasPlay = typeof stateDef?.play === 'function';
    let playFinished = !hasPlay;
    let playRunning = false;
    let playAttempts = 0;
    let playTimer = null;

    const tryRunPlay = async () => {
      if (playFinished || playRunning) return;
      playRunning = true;
      playAttempts += 1;
      try {
        const done = await stateDef.play(document, window);
        if (done !== false) {
          playFinished = true;
          if (playTimer) {
            window.clearTimeout(playTimer);
            playTimer = null;
          }
          window.setTimeout(reportHeight, 150);
          return;
        }
      } catch {
        // retry until target element mounts
      } finally {
        playRunning = false;
      }
      if (!playFinished && playAttempts < 40) {
        playTimer = window.setTimeout(tryRunPlay, 150);
      }
    };

    const mo = new MutationObserver(() => {
      scheduleReport();
      if (!playFinished) {
        window.setTimeout(tryRunPlay, 50);
      }
    });
    mo.observe(target, { childList: true, subtree: true });

    document.fonts?.ready?.then(() => scheduleReport()).catch(() => {});
    scheduleReport();

    if (hasPlay) {
      playTimer = window.setTimeout(tryRunPlay, 200);
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', attachObservers, { once: true });
  } else {
    window.setTimeout(attachObservers, 0);
  }

  // Forward wheel/pinch events so panning & zooming works seamlessly even while hovering
  // over live interactive iframes, while preserving scrolling inside drawers and horizontal rails.
  window.addEventListener(
    'wheel',
    (e) => {
      const wantsZoom = e.ctrlKey || e.metaKey;
      const allowDocScroll = currentHeightMode === 'viewport';
      const innerScroll = !wantsZoom && canElementScroll(e.target, e.deltaX, e.deltaY, document, allowDocScroll);
      if (wantsZoom || !innerScroll) {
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
    loopLocked = false;
    loopHits = 0;
    window.parent?.postMessage(
      { type: 'cozy-canvas:route', frameId: params.frameId, pathname: window.location.pathname },
      parentOrigin,
    );
    scheduleReport();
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
    } else if (data.type === 'cozy-canvas:config') {
      const nextMode = data.heightMode === 'viewport' ? 'viewport' : 'full';
      const nextVh = Number.isFinite(data.viewportHeight) && data.viewportHeight >= 320
        ? Math.round(data.viewportHeight)
        : baseVh;
      const changed = nextMode !== currentHeightMode || nextVh !== baseVh;
      currentHeightMode = nextMode;
      baseVh = nextVh;
      if (changed) {
        loopLocked = false;
        loopHits = 0;
        lastReported = 0;
        applyFrameStyle();
        scheduleReport();
      }
    }
  });

  // Re-resolve anchored pins whenever DOM/layout shifts
  window.setInterval(resolvePinRects, 800);

  return true;
}
