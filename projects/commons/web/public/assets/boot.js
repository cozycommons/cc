// Runs beside the entry script, because nothing in it can help when it is the file that is missing: during a release
// one server's page can name files that only the other server has. `chunkRecovery.js` shares this budget for later files.
(() => {
  const RELOADS = 'cozy.reloads.v1';
  const MISSED = 'cozy.boot.missed.v1';
  const WINDOW_MS = 10 * 60_000;
  const DELAYS_MS = [0, 5_000, 15_000];
  const ASK_LIMIT_MS = 4_000;
  const styles = [...document.querySelectorAll('link[rel="stylesheet"]')];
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
    const files = [...document.querySelectorAll('link[rel="modulepreload"]')]
      .map(({href}) => fetch(href, {cache: 'no-cache'}).then((answer) => answer.blob()).catch(() => {}));
    return Promise.race([Promise.all(files), new Promise((done) => { setTimeout(done, ASK_LIMIT_MS); })]);
  }

  function giveUp(text) {
    const build = document.querySelector('meta[name="cozy-build"]')?.content.slice(0, 7) || 'local';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Try again';
    button.style.cssText = 'display:block;margin:16px auto;padding:12px 28px;border:0;border-radius:999px;background:#EFA63A;color:#2B211B;font:inherit;cursor:pointer';
    button.addEventListener('click', () => { void askAgain().then(() => location.reload()); });
    const stamp = document.createElement('small');
    stamp.style.cssText = 'font-size:13px;font-weight:600';
    stamp.textContent = `Page files missing · ${new Date().toISOString().slice(11, 16)} UTC · build ${build}`;
    text.style.cssText = 'display:block;min-height:0;margin:0;padding:30vh 20px 0;text-align:center;font:800 20px system-ui,sans-serif';
    text.replaceChildren(navigator.onLine === false ? 'No internet right now.' : 'This page did not open this time.', button, stamp);
  }

  function missing() {
    if (handled) return;
    handled = true;
    const wait = nextDelay();
    if (wait === null) {
      if (boot()) giveUp(boot());
      return;
    }
    window.cozyReloading = true;
    if (boot()) boot().textContent = 'Still loading…';
    setTimeout(() => { void askAgain().then(() => location.reload()); }, wait);
  }

  addEventListener('error', ({target}) => {
    if (boot() && target?.tagName === 'SCRIPT' && target.type === 'module') missing();
  }, true);
  // Safari gives a stylesheet that was not found an empty sheet, and other browsers none.
  addEventListener('load', () => {
    if (styles.some(({sheet}) => !sheet?.cssRules.length)) missing();
  });
})();
