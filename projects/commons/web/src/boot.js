import {encodePhotoCode} from '../../../../packages/cozy-perf/src/photoCode.mjs';
import {isKids, showKidsRetry} from './kidsRetry.js';

// Runs beside the entry script, because nothing in it can help when it is the file that is missing: during a release
// one server's page can name files that only the other server has. `chunkRecovery.js` shares this budget for later files.
(() => {
  const RELOADS = 'cozy.reloads.v1';
  const MISSED = 'cozy.boot.missed.v1';
  const WINDOW_MS = 10 * 60_000;
  const DELAYS_MS = [0, 5_000, 15_000];
  const ASK_LIMIT_MS = 4_000;
  // A page that is still here this long after its reload began did not go: iPadOS can drop a reload without a network.
  const STUCK_MS = 20_000;
  const FAILED = 'cozy.boot.failed.v1';
  const FAILED_KEPT = 5;
  // Pages whose connect-src has no Perf address (`documentKind` in csp.js). Their report waits for another page.
  const SILENT = /^\/(account|oauth\/consent|fridge)(\/|$)/i;
  const CANVAS = /^\/(__)?canvas(\/|$)/i;
  const styles = [...document.querySelectorAll('link[rel="stylesheet"]')].filter(({href}) => href.startsWith(new URL('/assets/', document.baseURI)));
  // React replaces this text, so it is only there while the app has not started.
  const boot = () => document.getElementById('boot');
  let handled = false;

  function nextDelay() {
    if (navigator.onLine === false) return null;
    try {
      const recent = [].concat(JSON.parse(sessionStorage.getItem(RELOADS)) ?? []).filter((at) => Date.now() - at < WINDOW_MS);
      if (recent.length >= DELAYS_MS.length) return null;
      const next = JSON.stringify([...recent, Date.now()]);
      sessionStorage.setItem(RELOADS, next);
      if (sessionStorage.getItem(RELOADS) !== next) return null;
      sessionStorage.setItem(MISSED, '1');
      return DELAYS_MS[recent.length];
    } catch {
      return null;
    }
  }

  // Safari answers an import after a reload with the 404 it remembers from a modulepreload link, until a fetch asks again.
  function askAgain() {
    const files = [...document.querySelectorAll('link[href^="/assets/"],script[type="module"][src^="/assets/"]')]
      .map(({href, src}) => fetch(href || src, {cache: 'no-cache'}).then((answer) => answer.blob()).catch(() => {}));
    return Promise.race([Promise.all(files), new Promise((done) => { setTimeout(done, ASK_LIMIT_MS); })]);
  }

  let leaving = false;
  // `stuck`: what to do if the page stays, which would otherwise wait for ever.
  function leave(stuck) {
    if (leaving) return;
    leaving = true;
    const stay = () => {
      leaving = false;
      window.cozyReloading = false;
      stuck();
    };
    void askAgain().then(() => {
      // A home screen app has no way back from the browser's own offline page.
      if (navigator.onLine === false) return stay();
      location.reload();
      setTimeout(stay, STUCK_MS);
    });
  }

  function showLoading(text) {
    if (isKids(location.pathname)) showKidsRetry(text);
    else text.textContent = 'Still loading…';
  }

  const newId = () => [...crypto.getRandomValues(new Uint8Array(8))].map((byte) => byte.toString(16).padStart(2, '0')).join('');

  function changeFailed(change) {
    try {
      localStorage.setItem(FAILED, JSON.stringify(change([].concat(JSON.parse(localStorage.getItem(FAILED)) ?? []))));
    } catch { /* A private window can refuse this. */ }
  }

  // Told at once, and kept for `chunkRecovery.js` to tell again if that did not arrive. Perf counts one trace once.
  // It holds random ids, the time and the build: nothing about the person or the address.
  function tell(event) {
    if (CANVAS.test(location.pathname) || location.search?.includes('__canvas_fixture=')) return;
    changeFailed((held) => [...held, event].slice(-FAILED_KEPT));
    const endpoint = document.querySelector('meta[name="cozy-perf"]')?.content;
    if (!/^https?:/.test(endpoint || '') || navigator.onLine === false || SILENT.test(location.pathname)) return;
    fetch(endpoint, {
      method: 'POST', keepalive: true, credentials: 'omit', headers: {'Content-Type': 'text/plain'}, body: JSON.stringify({v: 1, events: [event]}),
    }).then(({ok}) => { if (ok) changeFailed((held) => held.filter(({id}) => id !== event.id)); }).catch(() => {});
  }

  function giveUp(text) {
    const build = document.querySelector('meta[name="cozy-build"]')?.content || '';
    const errorClass = navigator.onLine === false ? 'offline' : 'chunk_load';
    const event = {
      v: 1, id: newId(), at: Date.now(), app: 'commons', trace: newId(), stage: 'chunk', status: 'error', error_class: errorClass, surface: 'commons',
      ...(/^[0-9a-f]{7,40}$/.test(build) && {build}),
    };
    // Without `text` the app is up and only its styles are missing, so there is no code on the screen to report.
    if (text) event.photo_code = encodePhotoCode({stage: 'chunk', errorClass, trace: event.trace});
    tell(event);
    if (!text) return;
    const time = new Date(event.at).toISOString().slice(11, 16);
    const show = () => {
      const offline = navigator.onLine === false;
      if (isKids(location.pathname)) {
        showKidsRetry(text, `${event.photo_code} ${time}Z ${build.slice(0, 7) || 'local'}`, () => {
          tell({...event, id: newId(), at: Date.now(), status: 'retry', photo_code: undefined});
          leave(show);
        }, offline);
        return;
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Try again';
      button.style.cssText = 'display:block;margin:20px auto;padding:14px 32px;border:0;border-radius:999px;background:#EFA63A;color:#2B211B;font:inherit;cursor:pointer';
      button.addEventListener('click', () => {
        showLoading(text);
        leave(show);
      });
      const stamp = document.createElement('small');
      stamp.style.cssText = 'font-size:14px;font-weight:600';
      stamp.textContent = `${event.photo_code} · ${time} UTC · build ${build.slice(0, 7) || 'local'}`;
      // Its own colours and no animation: index.css fades #boot in from nothing, and may itself be the missing file.
      text.style.cssText = 'animation:none;opacity:1;position:fixed;inset:0;display:block;box-sizing:border-box;overflow:auto;margin:0;padding:30vh 20px 20px;'
        + 'background:#D9F1F4;color:#3B322B;text-align:center;font:800 22px system-ui,sans-serif';
      text.replaceChildren(offline ? 'No internet right now.' : 'This page did not open this time.', button, stamp);
    };
    show();
    if (errorClass !== 'offline') return;
    // Only an offline page opens by itself later. Any other failure keeps its code on the screen for a photo.
    const resume = () => {
      if (navigator.onLine === false || document.visibilityState === 'hidden' || leaving) return;
      showLoading(text);
      leave(show);
    };
    // The second is for a home screen app that slept while the network came back.
    ['online', 'visibilitychange'].forEach((type) => addEventListener(type, resume));
  }

  // The app is up without its styles. Cover it, so that nobody starts on a page that is about to reload.
  function cover() {
    const root = document.getElementById('root');
    if (root) root.inert = true;
    const over = document.createElement('p');
    over.setAttribute('role', 'status');
    over.textContent = 'Still loading…';
    over.style.cssText = 'position:fixed;inset:0;z-index:2147483647;margin:0;padding:45vh 20px 0;background:#D9F1F4;color:#3B322B;text-align:center;font:800 22px system-ui,sans-serif';
    if (isKids(location.pathname)) showKidsRetry(over);
    document.body.append(over);
    return () => {
      over.remove();
      if (root) root.inert = false;
    };
  }

  // `text`: the loading text, while the app has not started. React may still be about to replace it when only styles are missing.
  function missing(text) {
    // `chunkRecovery.js` sets this when a later file is missing too. One reload answers both.
    if (handled || window.cozyReloading) return;
    handled = true;
    const wait = nextDelay();
    if (wait === null) {
      giveUp(text);
      return;
    }
    window.cozyReloading = true;
    const uncover = text ? showLoading(text) : cover();
    setTimeout(() => leave(() => {
      uncover?.();
      giveUp(text);
    }), wait);
  }

  if (boot() && isKids(location.pathname)) showKidsRetry(boot());
  addEventListener('error', ({target}) => {
    if (boot() && target?.tagName === 'SCRIPT' && target.type === 'module') missing(boot());
  }, true);
  // Safari gives a stylesheet that was not found an empty sheet, and other browsers none.
  function isMissing({sheet}) {
    try { return !sheet?.cssRules.length; } catch { return false; }
  }
  addEventListener('load', () => {
    if (styles.some(isMissing)) missing(null);
  });
})();
