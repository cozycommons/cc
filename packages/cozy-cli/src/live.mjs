// One signed-in load of the real Kids page: the shelf, then a game.
// The sign-in link is a password. It goes from a private file straight into Chrome, and never into an argument, a log
// or an error.
import {spawn} from 'node:child_process';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {findChrome, openChrome} from './chrome.mjs';
import {CliError, redact} from './result.mjs';

const PATH = '/arcade/kids';
const SIGN_IN_MS = 30_000;
const TESTER_MS = 60_000;
// This run reads the page's reports as the page makes them. None may arrive, or it would count as a player.
const REPORTS = ['*/arcade/telemetry/load*', '*/arcade/*/performance/*', '*perf-ingest.cozycommons.dev*'];
const LOST = ['stuck', 'unsure', 'session_error', 'session_timeout', 'shelf_error'];

async function signInLink({python, tester}) {
  const folder = await mkdtemp(join(tmpdir(), 'cozy-perf-link-'));
  const file = join(folder, 'link');
  try {
    const {status, log} = await new Promise((resolve) => {
      let text = '';
      const child = spawn(python, [tester, '--target', 'commons', '--next', PATH, '--out', file], {
        stdio: ['ignore', 'ignore', 'pipe'], timeout: TESTER_MS,
      });
      child.stderr.on('data', (data) => { text = (text + data).slice(-4000); });
      child.once('error', () => resolve({status: null, log: 'Python 3 was not found.'}));
      child.once('close', (code) => resolve({status: code, log: text}));
    });
    if (status !== 0) {
      const why = redact(log).trim().split('\n').at(-1) || 'no reason given';
      const refused = /not connected yet|valid cct_|HTTP 4\d\d/.test(log);
      throw new CliError(refused ? 'AUTH_ERROR' : 'INCONCLUSIVE', `Could not get a sign-in link: ${why}`, {
        hint: refused ? 'Connect this computer once: python3 scripts/cozy-tester.py connect' : undefined,
      });
    }
    return new URL((await readFile(file, 'utf8')).trim());
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('INCONCLUSIVE', 'The sign-in link could not be read.');
  } finally {
    await rm(folder, {recursive: true, force: true});
  }
}

export async function runLive({site, game, viewport, cache, sloMs, chrome: chromePath, env, paths, note}) {
  const [width, height] = viewport.split('x').map(Number);
  const path = findChrome(chromePath, env);
  if (!path) throw new CliError('INCONCLUSIVE', 'Chrome was not found.', {hint: 'Pass --chrome or set CHROME_PATH.'});
  note('Asking for a sign-in link');
  const link = await signInLink(paths);
  if (link.origin !== site.origin) throw new CliError('INVALID', `The test account signs in at ${link.host}, not at ${site.host}.`);

  const chrome = await openChrome(path);
  const problems = {console_errors: [], page_errors: [], failed_requests: []};
  const reports = [];
  const requests = new Map();
  let watching = false;
  const keep = (list, text) => { if (watching && list.length < 20) list.push(redact(text).slice(0, 400)); };
  chrome.listen(({method, params, sessionId}) => {
    if (method === 'Target.attachedToTarget') {
      for (const domain of ['Runtime', 'Network']) void chrome.send(`${domain}.enable`, {}, params.sessionId).catch(() => {});
      void chrome.send('Network.setBlockedURLs', {urls: REPORTS}, params.sessionId).catch(() => {});
    }
    if (method === 'Runtime.exceptionThrown') keep(problems.page_errors, params.exceptionDetails.exception?.description || params.exceptionDetails.text);
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') keep(problems.console_errors, params.args.map((arg) => arg.value ?? arg.description ?? '').join(' '));
    if (method === 'Network.requestWillBeSent') {
      const {url, method: verb, postData} = params.request;
      requests.set(`${sessionId}:${params.requestId}`, `${verb} ${url}`);
      if (watching && verb === 'POST' && new URL(url).pathname === '/arcade/telemetry/load' && postData) {
        try { reports.push(JSON.parse(postData)); } catch { /* not a report */ }
      }
    }
    if (method === 'Network.responseReceived' && params.response.status >= 400) {
      keep(problems.failed_requests, `${params.response.status} ${requests.get(`${sessionId}:${params.requestId}`) || ''}`);
    }
  });
  const evaluate = async (expression) => {
    const {result, exceptionDetails} = await chrome.page('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
    if (exceptionDetails) throw new Error('The page refused a check');
    return result.value;
  };
  // The page can be between two documents, so a check that throws is one that has not passed yet.
  const until = async (check, ms) => {
    const stop = performance.now() + ms;
    do {
      const value = await Promise.resolve().then(check).catch(() => null);
      if (value) return value;
      await sleep(40);
    } while (performance.now() < stop);
    return null;
  };
  const onShelf = `location.pathname === ${JSON.stringify(PATH)} && Boolean(document.querySelector('button[aria-label^="Play "]'))`;

  try {
    await Promise.all(['Page', 'Runtime', 'Network'].map((domain) => chrome.page(`${domain}.enable`)));
    await chrome.page('Network.setBlockedURLs', {urls: REPORTS});
    await chrome.page('Target.setAutoAttach', {autoAttach: true, waitForDebuggerOnStart: false, flatten: true});
    await chrome.page('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false});
    note('Signing in as the test account');
    await chrome.page('Page.navigate', {url: link.href});
    if (!await until(() => evaluate(`${onShelf} && Boolean(Object.keys(localStorage).find((key) => key.endsWith('-auth-token')))`), SIGN_IN_MS)) {
      throw new CliError('INCONCLUSIVE', 'The page did not get past signing in, so nothing was measured.');
    }
    const games = await evaluate(`JSON.parse(localStorage.getItem('arcade.kids.catalog.v1') || '[]').map(({id, title}) => ({id, title}))`).catch(() => []);
    const wanted = game ? games.find(({id}) => id === game) : null;
    if (game && !wanted) throw new CliError('INVALID', `The Kids shelf has no game called ${game}.`, {data: {games: games.map(({id}) => id)}});
    let forget;
    await chrome.page('Page.navigate', {url: 'about:blank'});
    if (cache === 'cold') {
      await chrome.page('Network.clearBrowserCache');
      await chrome.page('Storage.clearDataForOrigin', {origin: site.origin, storageTypes: 'cache_storage,service_workers'});
      // Runs before the page's own code. Signing in stays, the remembered shelf does not.
      ({identifier: forget} = await chrome.page('Page.addScriptToEvaluateOnNewDocument', {
        source: `if (location.origin === ${JSON.stringify(site.origin)}) for (const key of Object.keys(localStorage)) if (key.startsWith('arcade.kids.')) localStorage.removeItem(key);`,
      }));
    }
    watching = true;

    note(`Loading the shelf (${cache} cache)`);
    const shelfAt = performance.now();
    await chrome.page('Page.navigate', {url: site.origin + PATH});
    const shown = await until(() => evaluate(onShelf), sloMs + 5000);
    const shelfMs = Math.round(performance.now() - shelfAt);
    if (forget) await chrome.page('Page.removeScriptToEvaluateOnNewDocument', {identifier: forget});
    const shelf = await until(() => reports.find((report) => report.game === '_shelf'), 5000);

    let played = null;
    let gameMs = null;
    if (shown) {
      const label = await evaluate(`(() => {
        const buttons = [...document.querySelectorAll('button[aria-label^="Play "]')];
        const button = buttons.find((each) => each.getAttribute('aria-label') === ${JSON.stringify(wanted ? `Play ${wanted.title}` : null)}) || ${wanted ? 'null' : 'buttons[0]'};
        button?.click();
        return button?.getAttribute('aria-label') || null;
      })()`);
      if (!label) throw new CliError('INCONCLUSIVE', `${game} is hidden on the test account's shelf.`);
      note(`Opening ${label.slice(5)}`);
      const gameAt = performance.now();
      const own = (outcomes) => () => reports.find((report) => report.game !== '_shelf' && outcomes.includes(report.outcome));
      played = await until(own(['painted', 'ready', ...LOST]), sloMs + 15_000);
      gameMs = played && Math.round(performance.now() - gameAt);
      if (played?.outcome === 'ready') played = await until(own(['painted']), 3000) || played;
      await sleep(500);
    }
    const opened = ['painted', 'ready'].includes(played?.outcome);
    const checks = [
      {name: 'shelf-loaded', ok: Boolean(shown), detail: {shelf_ms: shown ? shelfMs : null}},
      {name: 'shelf-in-time', ok: Boolean(shown) && shelfMs <= sloMs, detail: {shelf_ms: shelfMs, slo_ms: sloMs}},
      {name: 'game-loaded', ok: opened, detail: {outcome: played?.outcome || null}},
      {name: 'game-in-time', ok: opened && gameMs <= sloMs, detail: {game_ms: gameMs, slo_ms: sloMs}},
      {name: 'no-page-errors', ok: !problems.page_errors.length, detail: problems.page_errors},
      {name: 'no-console-errors', ok: !problems.console_errors.length, detail: problems.console_errors},
    ];
    const facts = (report) => report && Object.fromEntries(['game', 'outcome', 'trace', 'request_id', 'photo_code', 'build', 'cache',
      'session_ms', 'html_ms', 'ready_ms', 'first_frame_ms', 'transfer_bytes'].filter((key) => key in report).map((key) => [key, report[key]]));
    return {
      verdict: checks.every(({ok}) => ok) ? 'PASS' : 'FAIL',
      site: site.origin + PATH, viewport, cache, slo_ms: sloMs, shelf_ms: shown ? shelfMs : null, game_ms: gameMs,
      shelf: facts(shelf), game: facts(played), checks, failed_requests: problems.failed_requests,
    };
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('INCONCLUSIVE', `The run stopped early: ${redact(error?.message)}`);
  } finally {
    await chrome.close();
  }
}
