// Drive Arcade staging headlessly as test accounts.
//   node play.mjs open --as ada --game sprint      sign in, open a game, screenshot
//   node play.mjs sprint --as ada                  play Sprint to its end, check it is listed in Your runs
//   node play.mjs room --as ada --with grace       a live Battle room through its join link, to a result on both sides
// Env: ARCADE_STAGING_URL (page origin), ARCADE_STAGING_API (API origin), ARCADE_STAGING_OUT (screenshots),
// ARCADE_STAGING_PLAYWRIGHT (path to a playwright or playwright-core package; default: resolve it).
import {mkdirSync, appendFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import path from 'node:path';

const argv = process.argv.slice(2);
const command = argv[0];
const option = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 ? argv[at + 1] : fallback;
};
const HOST = process.env.ARCADE_STAGING_TAILNET_HOST;
const WEB = (process.env.ARCADE_STAGING_URL || (HOST && `https://${HOST}:8453`) || '').replace(/\/$/, '');
if (!WEB) {
  console.error('Set ARCADE_STAGING_TAILNET_HOST or ARCADE_STAGING_URL');
  process.exit(2);
}
const API = (process.env.ARCADE_STAGING_API || WEB.replace(/:8453$/, ':8455')).replace(/\/$/, '');
const OUT = process.env.ARCADE_STAGING_OUT || 'arcade-staging-shots';
const STAMP = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
mkdirSync(OUT, {recursive: true});
const LOG = path.join(OUT, `log-${command}-${STAMP}.jsonl`);
const t0 = Date.now();
const note = (what, data = {}) => {
  const line = JSON.stringify({t: ((Date.now() - t0) / 1000).toFixed(1), what, ...data});
  console.log(line.slice(0, 800));
  appendFileSync(LOG, line + '\n');
};

const module = process.env.ARCADE_STAGING_PLAYWRIGHT
  ? await import(pathToFileURL(path.join(process.env.ARCADE_STAGING_PLAYWRIGHT, 'index.mjs')).href)
  : await import('playwright').catch(() => import('playwright-core'));
const {chromium} = module.default ?? module;
const browser = await chromium.launch({headless: true,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required']});

const sides = [];
async function person(name) {
  const context = await browser.newContext({viewport: {width: 1280, height: 900}});
  const page = await context.newPage();
  const side = {name, page, errors: []};
  sides.push(side);
  page.on('pageerror', e => side.errors.push(e.message.slice(0, 300)));
  page.on('console', m => { if (/Error #|AVM2 error|panicked|VerifyError/i.test(m.text())) side.errors.push(m.text().slice(0, 300)); });
  side.shot = async label => page.screenshot({path: path.join(OUT, `${label}-${name}.png`)});
  side.signIn = async next => {
    await page.goto(`${WEB}/staging/as/${name}?next=${encodeURIComponent(next)}`);
    await page.waitForURL(url => !url.pathname.startsWith('/staging/'), {timeout: 30000});
  };
  side.api = async route => page.evaluate(async ([api, route]) => {
    const key = Object.keys(localStorage).find(k => /^sb-.*-auth-token$/.test(k));
    const token = JSON.parse(localStorage.getItem(key)).access_token;
    const response = await fetch(api + route, {headers: {Authorization: 'Bearer ' + token}});
    return response.json();
  }, [API, route]);
  side.frame = () => page.frames().find(f => f.url().includes('/arcade/frame'));
  side.stats = async () => {
    try { return await side.frame().evaluate(() => document.querySelector('ruffle-player').as3_shellStats()); } catch { return null; }
  };
  side.until = async (what, test, timeout = 60000) => {
    const deadline = Date.now() + timeout;
    let last;
    for (;;) {
      last = await side.stats();
      if (last && test(last)) return last;
      if (Date.now() > deadline) {
        await side.shot(`stuck-${what.replace(/\W+/g, '-')}`);
        throw new Error(`${name}: waited for ${what}; state ${last?.state}, room ${JSON.stringify(last?.room)?.slice(0, 300)}`);
      }
      await page.waitForTimeout(150);
    }
  };
  side.click = async id => {
    const stats = await side.until(`button ${id}`, s => s.targets?.some(t => t.id === id));
    const target = stats.targets.find(t => t.id === id);
    const box = await page.locator('iframe').boundingBox();
    await page.mouse.click(box.x + target.x, box.y + target.y);
    await page.waitForTimeout(250);
  };
  side.open = async route => {
    await side.signIn(route);
    await page.getByRole('button', {name: /^\W*Play$/}).or(page.getByRole('link', {name: /^\W*Play$/})).first()
      .click({timeout: 30000});
    for (let i = 0; i < 200 && !side.frame(); i++) await page.waitForTimeout(150);
    const frame = side.frame();
    if (!frame) throw new Error(`${name}: no player frame`);
    await frame.locator('ruffle-player').waitFor({timeout: 90000});
    await frame.waitForFunction(() => document.querySelector('ruffle-player')?.as3_shellStats, null, {timeout: 90000});
    await frame.locator('ruffle-player').evaluate(p => p.shadowRoot.append(Object.assign(document.createElement('style'),
      {textContent: '#hardware-acceleration-modal { display: none !important; }'})));
    note('opened', {name, frame: frame.url().split('?')[0], page: page.url()});
  };
  side.focusGame = async () => {
    const box = await page.locator('iframe').boundingBox();
    await page.mouse.click(box.x + box.width * 0.84, box.y + box.height * 0.93);
  };
  side.toTitle = async () => {
    await side.until('Battle to open', s => s.state === 'playing', 90000);
    await page.waitForTimeout(5000);
    await side.focusGame();
    for (let n = 0; n < 4; n++) {
      await page.keyboard.press('Escape', {delay: 60});
      if (await side.until('the mode screen', s => s.state === 'select', 4000).then(() => true, () => false)) break;
    }
    await page.waitForTimeout(600);
    await page.keyboard.press('Escape', {delay: 60});
    await side.until('the title', s => s.state === 'title');
  };
  return side;
}

const brief = s => s && {state: s.state, targets: s.targets?.map(t => t.id),
  room: s.room && {phase: s.room.phase, members: s.room.state?.members?.map(m => [m.connected, m.ready]),
    result: s.room.probe?.result && {outcome: s.room.probe.result.outcome, mine: s.room.probe.result.mine?.reason,
      theirs: s.room.probe.result.theirs?.reason}}};
const lobby = side => side.until('the ready screen', s => s.state === 'room' && s.room?.phase === 'lobby' && s.room.state?.members?.length === 2, 60000);
const playing = side => side.until('the match to start', s => s.state === 'playing' && s.room?.probe?.state === 'playing', 90000);
const finished = (side, timeout) => side.until('the result', s => s.state === 'results' && s.room?.probe?.result, timeout);

async function dropUntil(side, done, gapMs) {
  for (let n = 0; ; n++) {
    const s = await side.stats();
    if (await done(s)) return s;
    if (n > 900) throw new Error(`${side.name}: the game never ended`);
    if (s?.state === 'playing') await side.page.keyboard.press('Space').catch(() => {});
    await side.page.waitForTimeout(gapMs);
  }
}

try {
  const me = option('as', 'ada');
  if (command === 'open') {
    const side = await person(me);
    await side.open(`/arcade?game=${option('game', 'sprint')}`);
    await side.page.waitForTimeout(4000);
    await side.shot(`open-${option('game', 'sprint')}`);
    note('state', {stats: brief(await side.stats()), errors: side.errors});
  } else if (command === 'sprint') {
    const side = await person(me);
    await side.signIn('/arcade?game=sprint');
    const before = (await side.api('/arcade/runs?game=sprint')).filter?.(run => run.complete).length ?? null;
    await side.open('/arcade?game=sprint');
    await side.until('Sprint to start', s => s.state === 'playing', 90000);
    await side.page.waitForTimeout(4000);
    await side.focusGame();
    await side.shot('sprint-playing');
    const end = await dropUntil(side, s => s && s.state !== 'playing', 120);
    note('sprint ended', {stats: brief(end)});
    await side.page.waitForTimeout(3000);
    await side.shot('sprint-ended');
    const runs = await side.api('/arcade/runs?game=sprint');
    const complete = runs.filter(run => run.complete);
    note('runs', {before, after: complete.length, newest: complete[0]});
    await side.page.goto(`${WEB}/arcade?game=sprint`);
    const recent = side.page.getByText(/^(Your|Recent) runs$/i).first();
    await recent.waitFor({timeout: 30000});
    await recent.scrollIntoViewIfNeeded();
    await side.page.waitForTimeout(1500);
    await side.shot('sprint-your-runs');
    const ok = before !== null && complete.length === before + 1;
    note(ok ? 'PASS sprint saved' : 'FAIL sprint not saved', {errors: side.errors});
    if (!ok) process.exitCode = 1;
  } else if (command === 'room') {
    const host = await person(me), guest = await person(option('with', 'grace'));
    await host.open('/arcade?game=battle');
    await host.toTitle();
    await host.click('friend');
    await host.until('rooms online', s => s.room?.phase === 'idle');
    await host.click('create');
    const made = await host.until('a room', s => s.room?.phase === 'lobby' && s.room.code);
    const link = made.room.link || `${WEB}/arcade?game=battle&room=${made.room.code}`;
    note('room made', {link});
    await host.shot('room-1-created');
    await guest.open(new URL(link, WEB).pathname + new URL(link, WEB).search);
    await guest.page.waitForTimeout(3000);
    await guest.shot('room-2-opened-from-link');
    await guest.click('join');
    await Promise.all([lobby(host), lobby(guest)]);
    await host.shot('room-3-ready'); await guest.shot('room-3-ready');
    const untimed = await host.until('the match choice', s => s.room?.untimed === true, 3000).then(() => true, () => false);
    if (!untimed) { await host.click('match'); await guest.until('last one standing', s => s.room.untimed === true); }
    await guest.click('ready'); await host.click('ready');
    await Promise.all([playing(host), playing(guest)]);
    await host.focusGame(); await guest.focusGame();
    await host.page.waitForTimeout(3000);
    await host.shot('room-4-playing'); await guest.shot('room-4-playing');
    await dropUntil(guest, async () => {
      const [a, b] = await Promise.all([host.stats(), guest.stats()]);
      return a?.state === 'results' && b?.state === 'results';
    }, 140);
    const [a, b] = await Promise.all([finished(host, 120000), finished(guest, 120000)]);
    note('room result', {[host.name]: brief(a).room.result, [guest.name]: brief(b).room.result});
    await host.shot('room-5-result'); await guest.shot('room-5-result');
    const agree = a.room.probe.result.outcome && b.room.probe.result.outcome && a.room.probe.result.outcome !== b.room.probe.result.outcome;
    note(agree ? 'PASS room match' : 'CHECK room outcomes', {errors: {[host.name]: host.errors, [guest.name]: guest.errors}});
  } else {
    throw new Error('usage: node play.mjs open|sprint|room --as NAME [--game GAME] [--with NAME]');
  }
} catch (error) {
  note('FAILED', {error: error.message});
  for (const side of sides) {
    await side.shot('failed').catch(() => {});
    note('page', {name: side.name, url: side.page.url(), text: (await side.page.locator('body').innerText().catch(() => '')).slice(0, 600)});
  }
  process.exitCode = 1;
} finally {
  await browser.close();
}
