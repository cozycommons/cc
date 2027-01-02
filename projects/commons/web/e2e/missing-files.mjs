// Opens Cozy Kids in Chrome while a release has left some of the page's files missing.
//   VITE_PERF_INGEST_URL=http://127.0.0.1:8000/perf npm run build && node e2e/missing-files.mjs [--shots <dir>]
// Without that address in the build, only what boot.js sends itself is checked.
import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {readQr} from '../src/perf/readQr.js';
import {decodePhotoCode} from '../../../../packages/cozy-perf/src/photoCode.mjs';
import {ensureBuild, listen, openChrome, servePages} from './chrome.mjs';

const {values: flags} = parseArgs({options: {shots: {type: 'string'}, chrome: {type: 'string'}}});
const BUILD = 'd54c3c16575291890d1af3bf2b4c17f03df530e9';
const SPENT = "if (!sessionStorage.getItem('cozy.reloads.v1')) sessionStorage.setItem('cozy.reloads.v1', JSON.stringify([1, 2, 3].map(() => Date.now())));";
const CORS = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*'};

ensureBuild();
if (flags.shots) await mkdir(flags.shots, {recursive: true});
const PAGE = await readFile(new URL('../dist/index.html', import.meta.url), 'utf8');
const PERF_BUILT = !PAGE.includes('name="cozy-perf" content=""');
const [, ENTRY] = /<script type="module"[^>]* src="([^"]+)"/.exec(PAGE);
const [, STYLE] = /<link rel="stylesheet"[^>]* href="([^"]+)"/.exec(PAGE);
const chrome = await openChrome(flags.chrome);
const servers = [];

// One tab on a server of its own. `gone(pathname, documents)` says which files are missing after that many page loads.
async function visit({path = '/arcade/kids', size = [390, 664], gone = () => false, before = '', perfDown = () => false}) {
  const seen = {documents: 0, events: [], refused: 0};
  let pages;
  const {server, origin} = await listen(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://app');
    if (pathname === '/perf') {
      let body = '';
      for await (const part of req) body += part;
      if (perfDown()) { seen.refused += 1; return res.writeHead(503, CORS).end(); }
      seen.events.push(...JSON.parse(body || '{"events":[]}').events);
      return res.writeHead(200, CORS).end('{}');
    }
    if (pathname.startsWith('/arcade/') && pathname !== '/arcade/kids') return res.writeHead(200, {...CORS, 'Content-Type': 'application/json'}).end('{"games":[]}');
    if (!/\.\w+$/.test(pathname)) {
      seen.documents += 1;
      // The policy that the real Arcade page is served with, as far as this page is concerned.
      res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; script-src-attr 'none'; style-src 'self' 'unsafe-inline'; connect-src 'self' ${origin}`);
      const end = res.end.bind(res);
      res.end = (body) => end(String(body).replace(/(name="cozy-build" content=")[^"]*/, `$1${BUILD}`).replace(/(name="cozy-perf" content=")[^"]*/, `$1${origin}/perf`));
    }
    if (gone(pathname, seen.documents)) return res.writeHead(404, {'Cache-Control': 'no-store'}).end();
    return pages(req, res);
  });
  servers.push(server);
  pages = servePages(origin);
  const tab = await chrome.tab(() => {});
  const js = async (expression) => (await tab.send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true})).result.value;
  await tab.send('Page.enable');
  await tab.send('Emulation.setDeviceMetricsOverride', {width: size[0], height: size[1], deviceScaleFactor: 1, mobile: false});
  // The page sends Perf nothing from a browser that says it is automated, and this run checks those reports.
  await tab.send('Page.addScriptToEvaluateOnNewDocument', {source: `Object.defineProperty(Navigator.prototype, 'webdriver', {get: () => false}); Element.prototype.requestPointerLock = () => Promise.reject(new Error('Not in tests')); if (location.protocol === 'http:') {${before}}`});
  await tab.send('Page.navigate', {url: origin + path});
  const until = async (expression, what, limit = 40_000) => {
    for (const end = Date.now() + limit; Date.now() < end; await sleep(100)) if (await js(expression).catch(() => false)) return;
    throw new Error(`${what}: ${await js('document.body.innerText').catch(() => '')}`);
  };
  const shot = async (name) => {
    const {data} = await tab.send('Page.captureScreenshot', {format: 'png'});
    if (flags.shots) await writeFile(join(flags.shots, `${name}.png`), Buffer.from(data, 'base64'));
  };
  return {seen, js, until, shot, tab, origin};
}

const FAILED = "Boolean(document.querySelector('#boot button svg'))";
const readStamp = async page => {
  const svg = await page.js(`document.querySelector('#boot button svg').getAttribute('viewBox')`);
  const path = await page.js(`document.querySelector('#boot button svg path').getAttribute('d')`);
  return readQr({getAttribute: () => svg, querySelector: () => ({getAttribute: () => path})});
};
const OPEN = "!document.getElementById('boot') && Boolean(document.querySelector('.kids-shell'))";
// What a person sees, not only what is in the document: the last screenshot of this screen was blank.
const VISIBLE = `(() => {
  const all = [document.getElementById('boot'), ...document.querySelectorAll('#boot button')];
  return all.length === 3 && all.every((each) => {
    const box = each.getBoundingClientRect();
    const top = document.elementFromPoint(box.x + box.width / 2, box.y + Math.min(box.height / 2, innerHeight - 1));
    return each.checkVisibility({opacityProperty: true, visibilityProperty: true}) && getComputedStyle(each).opacity === '1'
      && box.width > 0 && box.top >= 0 && box.bottom <= innerHeight && box.right <= innerWidth && (each === top || each.contains(top));
  });
})()`;

const checks = {
  async 'the entry script never comes: three reloads, then a visible way to try again, told once'() {
    const page = await visit({gone: (file) => file === ENTRY});
    await page.until(FAILED, 'the failure screen');
    assert.equal(page.seen.documents, 4);
    assert.equal(await page.js(VISIBLE), true);
    await page.shot('entry-missing-phone');
    const [code] = /CZ-\w{4}-\w{4}/.exec(await readStamp(page));
    await sleep(300);
    assert.equal(page.seen.events.length, 1);
    const [event] = page.seen.events;
    assert.deepEqual([event.photo_code, event.status, event.stage, event.build], [code, 'error', 'chunk', BUILD]);
    assert.equal(decodePhotoCode(code).tracePrefix, event.trace.slice(0, 7));
    assert.equal(await page.js("localStorage.getItem('cozy.boot.failed.v1')"), '[]');
  },
  async 'the entry script and its styles are both missing'() {
    const page = await visit({size: [1024, 768], before: SPENT, gone: (file) => file === ENTRY || file === STYLE});
    await page.until(FAILED, 'the failure screen');
    assert.equal(await page.js(VISIBLE), true);
    await sleep(300);
    assert.equal(page.seen.events.length, 1);
    await page.shot('entry-and-styles-missing-ipad');
  },
  async 'a failure that Perf could not hear is told with its own code by the next page that opens'() {
    let down = true;
    const page = await visit({before: SPENT, gone: (file, documents) => documents < 2 && file === ENTRY, perfDown: () => down});
    await page.until(FAILED, 'the failure screen');
    const [code] = /CZ-\w{4}-\w{4}/.exec(await readStamp(page));
    await sleep(300);
    assert.equal(page.seen.refused, 1);
    down = false;
    await page.js("document.querySelector('#boot button').click()");
    await page.until(OPEN, 'Cozy Kids');
    if (PERF_BUILT) {
      await sleep(1000);
      assert.deepEqual(page.seen.events.filter((event) => event.photo_code === code).map(({status, build}) => [status, build]), [['error', BUILD]]);
    }
  },
  async 'the entry script comes back: the page opens and nothing is told as a failure'() {
    const page = await visit({gone: (file, documents) => documents < 3 && file === ENTRY});
    await page.until("document.querySelector('#boot [role=progressbar]')", 'loading bar');
    await page.shot('loading');
    await page.until(OPEN, 'Cozy Kids');
    await sleep(500);
    assert.equal(page.seen.documents, 3);
    assert.deepEqual(page.seen.events.filter(({status, photo_code: code}) => status === 'error' || code), []);
    await page.shot('recovered');
  },
  async 'the styles are missing: the app is covered until the reload that brings them'() {
    const page = await visit({gone: (file, documents) => documents < 3 && file === STYLE});
    await page.until("document.querySelector('body > [role=status] [role=progressbar]') && document.getElementById('root').inert", 'the cover');
    await page.until(`${OPEN} && !document.getElementById('root').inert && document.readyState === 'complete' && [...document.styleSheets].length > 0`, 'Cozy Kids with its styles');
    assert.equal(page.seen.documents, 3);
  },
  async 'the visit counter is missing: nothing reloads'() {
    const page = await visit({gone: (file) => /\/RouteAnalytics-/.test(file)});
    await page.until(OPEN, 'Cozy Kids');
    await sleep(6000);
    assert.equal(page.seen.documents, 1);
    assert.equal(await page.js("sessionStorage.getItem('cozy.reloads.v1')"), null);
  },
};

const results = await Promise.all(Object.entries(checks).map(async ([name, check]) => {
  try { await check(); console.log(`ok   ${name}`); return true; } catch (error) { console.log(`FAIL ${name}\n     ${error.message}`); return false; }
}));
await chrome.close();
servers.forEach((server) => { server.closeAllConnections(); server.close(); });
process.exitCode = results.every(Boolean) ? 0 : 1;
