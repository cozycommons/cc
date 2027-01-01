// Local only. The verified movie and Ruffle come from the user's installed package.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const frontend = fileURLToPath(new URL('../', import.meta.url));
const backend = fileURLToPath(new URL('../../backend/', import.meta.url));
assert(process.env.ARCADE_PACKAGE_PATH, 'Set ARCADE_PACKAGE_PATH to the unpacked, verified Arcade package.');
const packagePath = await realpath(process.env.ARCADE_PACKAGE_PATH);
const require = createRequire(process.env.ARCADE_QA_MODULES || import.meta.url);
const {chromium} = require('playwright');
const dir = await mkdtemp(join(tmpdir(), 'arcade-practice-'));
let server, browser;

function readPort(child) {
  const lines = createInterface({input: child.stdout});
  return once(lines, 'line', {signal: AbortSignal.timeout(10000)})
    .then(([port]) => {
      assert.match(port, /^\d+$/);
      return port;
    }).finally(() => lines.close());
}

async function countBoardChanges(page, images) {
  return page.evaluate(async shots => {
    const pixels = await Promise.all(shots.map(async shot => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + shot;
      await image.decode();
      const canvas = Object.assign(document.createElement('canvas'), {width: image.width, height: image.height});
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    }));
    const changed = (a, b) => {
      let count = 0;
      for (let i = 0; i < a.length; i += 4) {
        if ([0, 1, 2].some(k => Math.abs(a[i + k] - b[i + k]) > 12)) count++;
      }
      return count;
    };
    return {baseline: changed(pixels[0], pixels[1]), withGhosts: changed(pixels[1], pixels[2])};
  }, images.map(image => image.toString('base64')));
}

try {
  const dist = join(dir, 'dist');
  server = spawn(process.env.ARCADE_QA_PYTHON || join(backend, '.venv', 'bin', 'python'),
    [join(frontend, 'e2e', 'arcade_practice_server.py'), dist], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {...process.env, ARCADE_PACKAGE_PATH: packagePath, PYTHONPATH: backend, PYTHONDONTWRITEBYTECODE: '1'},
    });
  const port = await readPort(server);
  const appOrigin = 'http://127.0.0.1:' + port;
  const playerOrigin = 'http://localhost:' + port;
  execFileSync(process.execPath, [join(frontend, 'node_modules', 'vite', 'bin', 'vite.js'),
    'build', '--outDir', dist, '--emptyOutDir'], {cwd: frontend, timeout: 120000, stdio: ['ignore', 'ignore', 'inherit'], env: {
    ...process.env, VITE_API_URL: playerOrigin, VITE_ARCADE_PLAYER_ORIGIN: playerOrigin,
    VITE_SUPABASE_URL: appOrigin, VITE_SUPABASE_ANON_KEY: 'sb_publishable_qa_placeholder',
  }});

  browser = await chromium.launch({headless: true, executablePath: process.env.ARCADE_QA_CHROMIUM,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-gpu-compositing']});
  const context = await browser.newContext({viewport: {width: 1366, height: 920}});
  let injected = false;
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (![playerOrigin, appOrigin].includes(url.origin)) return route.abort();
    if (url.origin !== playerOrigin) return route.continue();
    if (url.pathname === '/arcade/frame') {
      const response = await route.fetch({maxRedirects: 0});
      const html = await response.text();
      assert.match(html, /<script src="frame\.js">/);
      return route.fulfill({response, body: html.replace('<script src="frame.js">',
        '<script src="player/qa-extension.js"></script><script src="frame.js">')});
    }
    if (url.pathname === '/arcade/player/qa-extension.js') {
      const response = await context.request.get(playerOrigin + '/arcade/player/ruffle.js', {maxRedirects: 0});
      assert(response.ok(), 'The installed package did not serve stock Ruffle.');
      const source = await response.text();
      assert.match(source, /installRuffle\("local"\)/);
      injected = true;
      // Install the unpatched release as an extension source before the frame boots.
      // Keep newest() on that source even if the frame loads another build.
      return route.fulfill({contentType: 'text/javascript', body: source
        .replace('installRuffle("local")', 'installRuffle("extension")') +
        '\n{const stock = window.RufflePlayer.sources.extension; window.RufflePlayer.newest = () => stock;}\n'});
    }
    return route.continue();
  });
  await context.addInitScript(() => {
    if (window.parent === window) return;
    // Leave the worker, bridge, and movie intact. Suppress just the first paint
    // so we can compare the same board before and after letting ghosts through.
    window.qaGhosts = {allow: false, plans: []};
    addEventListener('message', event => {
      if (event.source !== parent || event.data?.type !== 'arcade-coach-plan') return;
      window.qaGhosts.plans.push(event.data);
      if (!window.qaGhosts.allow) event.stopImmediatePropagation();
    }, {capture: true});
  });

  const page = await context.newPage();
  await page.goto(appOrigin + '/arcade');
  if (process.env.ARCADE_QA_STANDALONE_ARCHIVE) {
    await page.getByRole('link', {name: 'Practice in Blocks', exact: true}).waitFor();
    await page.getByRole('link', {name: 'Battle Practice', exact: true}).waitFor();
  }
  await page.getByRole('link', {name: 'Practice', exact: true}).click();
  await page.getByRole('button', {name: 'Start practice', exact: true}).click();
  const handle = await page.locator('iframe').elementHandle();
  const frame = await handle.contentFrame();
  const player = frame.locator('#game > *');
  await frame.waitForFunction(() => document.querySelector('#game > *')?.ruffle().metadata, null, {timeout: 20000});
  assert(injected);
  assert(await frame.evaluate(() => window.RufflePlayer.newest() === window.RufflePlayer.sources.extension),
    'The competing stock Ruffle was not the default source.');
  await player.evaluate(element => {
    const warning = element.shadowRoot.querySelector('#hardware-acceleration-modal');
    if (warning && !warning.classList.contains('hidden')) warning.querySelector('.close-modal').click();
  });
  const start = page.getByRole('button', {name: 'Start round', exact: true});
  const hint = page.getByRole('region', {name: 'Practice coach'}).getByText(/on ghost 1/);
  await Promise.race([start.waitFor({timeout: 10000}), hint.waitFor({timeout: 10000})]);
  if (await start.isVisible()) {
    try { await start.click({timeout: 1500}); }
    catch (error) { if (await start.isVisible()) throw error; } // The movie can begin on its own.
  }
  await hint.waitFor({timeout: 12000}).catch(() => {
    throw new Error('The Sprint movie loaded, but the coach never produced a hint with the competing Ruffle present.');
  });
  await frame.waitForFunction(() => window.qaGhosts.plans.length > 0);
  const initial = await frame.evaluate(() => window.qaGhosts.plans.at(-1));
  assert.deepEqual(initial.ghosts.map(ghost => ghost.n), [1, 2]);

  // Crop the well below the falling piece. Do not count UI or clock animation.
  const board = await player.boundingBox();
  const clip = {x: Math.floor(board.x + board.width * .22), y: Math.floor(board.y + board.height * .55),
    width: Math.floor(board.width * .52), height: Math.floor(board.height * .40)};
  const off1 = await page.screenshot({clip}), off2 = await page.screenshot({clip});
  const before = await frame.evaluate(() => {
    window.qaGhosts.allow = true;
    return window.qaGhosts.plans.length;
  });
  // Leaving test mode draws the ghosts again for the same piece.
  const testMode = page.getByRole('button', {name: 'Test mode', exact: true});
  await testMode.click();
  await testMode.click();
  await frame.waitForFunction(count => window.qaGhosts.plans.slice(count).some(plan => plan.ghosts.length), before);
  const next = await frame.evaluate(() => window.qaGhosts.plans.at(-1));
  assert.equal(next.serial, initial.serial, 'The piece changed before the visual comparison.');
  assert.deepEqual(next.ghosts.map(ghost => ghost.n), [1, 2]);
  await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const on = await page.screenshot({clip});
  const diff = await countBoardChanges(page, [off1, off2, on]);
  assert(diff.withGhosts > Math.max(50, diff.baseline * 2), 'The coach sent two ghosts but they did not visibly change the board.');
  console.log('Practice ghosts rendered with a competing Ruffle source', diff);
} finally {
  try { await browser?.close(); }
  finally {
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, 'exit');
      server.kill();
      await stopped;
    }
    await rm(dir, {recursive: true, force: true});
  }
}
