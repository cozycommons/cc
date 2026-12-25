// Randomized impatient-player walker for Cozy Arcade pages.
//   node e2e/arcade-walk.mjs --seed 41          repeat one walk with trace
//   nice node e2e/arcade-walk.mjs --walks 300   run 300 seeded walks (<= 4 tabs)
import {existsSync} from 'node:fs';
import {appendFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {DIST, findChrome, listen, openChrome, pages} from './arcade-chrome.mjs';
import {USER, reply, session} from './arcade-pages-api.mjs';

const {values: flags} = parseArgs({options: {
  seed: {type: 'string'}, walks: {type: 'string'}, start: {type: 'string'}, steps: {type: 'string'},
  tabs: {type: 'string'}, chrome: {type: 'string'}, log: {type: 'string'}, verbose: {type: 'boolean'},
}});
const CHROME = findChrome(flags.chrome), SINGLE = flags.seed !== undefined;
const START = Number(flags.seed ?? flags.start ?? 1), WALKS = SINGLE ? 1 : Number(flags.walks ?? 300);
const STEPS = Number(flags.steps ?? 40), TABS = SINGLE ? 1 : Math.min(4, Math.max(1, Number(flags.tabs ?? 4)));
const WIDTHS = [360, 768, 1440], KEYS = ['Tab', 'Enter', 'Escape'], FAULTS = ['slow', '500', '401', 'drop'];
const MUTATIONS = ['host-leaves', 'kicked', 'full', 'gone', 'friend-joins'];
const BO1_STARTS = ['/arcade/bo1', '/arcade/bo1/zm-bo1234', '/arcade/bo1/mp-host01'];
const OTHER_STARTS = ['/arcade', '/arcade/mw3', '/arcade/mw3/mw3-dome-bo1234', '/arcade/mw2', '/arcade/halo', '/arcade/halo/blood-bo1234', '/arcade/openbf', '/arcade/openbf/tat2-bo1234', '/arcade/h1', '/arcade/h1/h1-ann123', '/arcade/minecraft', '/arcade/profile', '/arcade/saves', '/arcade/kids'];
const BO1_LBL = {mode: {zm: 'Zombies', mp: 'Multiplayer'}, map: {zombie_theater: 'Kino der Toten', zombietron: 'Dead Ops Arcade', mp_nuked: 'Nuketown'}, gametype: {zclassic: 'Classic Zombies', zdoa: 'Dead Ops Arcade', tdm: 'Team Deathmatch', dom: 'Domination'}, diff: {easy: 'Recruit', normal: 'Regular', hard: 'Hardened', fu: 'Veteran'}};
const makeRng = seed => {let s = seed >>> 0; const next = () => {s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296;}; return {next, int: n => Math.floor(next() * n), pick: a => a[Math.floor(next() * a.length)]};};

function createApi() {
  const st = {fault: 'ok', rooms: {}, stats: {rooms: 0, launches: 0, sessions: 0}, seq: 0, fseq: 0, base: ''};
  const mem = (id, name, isHost) => ({user_id: id, id, name, is_host: isHost, ready: true, connected: false, online: true, ip: null, peer_id: isHost ? 0 : 1});
  const labelBo1 = s => ({mode: s.mode || 'zm', mode_label: BO1_LBL.mode[s.mode || 'zm'] || s.mode, map: s.map || 'zombie_theater', map_label: BO1_LBL.map[s.map || 'zombie_theater'] || s.map, gametype: s.gametype || 'zclassic', gametype_label: BO1_LBL.gametype[s.gametype || 'zclassic'] || s.gametype, max_players: s.max_players || (s.mode === 'mp' ? 18 : 4), bots: s.bots ?? 0, bot_difficulty: s.bot_difficulty || 'normal', bot_difficulty_label: BO1_LBL.diff[s.bot_difficulty || 'normal'] || 'Regular'});
  const ser = (game, r, origin) => {const out = {...r, is_host: r.host_user_id === USER.id, member_count: r.members.length, peer_count: r.members.filter(m => m.connected).length, relay: {url: 'wss://relay.example.test/', ticket: 'made-up', expires_at: 1, peer_id: 0}}; if (game === 'bo1') out.fridge = {token: 'bo1f.madeup', game_url: `${origin}/arcade/bo1/fridge/game/`, update_url: `${origin}/arcade/bo1/fridge/update/`}; delete out.banned; return out;};
  const reset = () => {
    st.fault = 'ok'; st.stats = {rooms: 0, launches: 0, sessions: 0}; st.seq = 0; st.fseq = 0;
    st.rooms = {
      bo1: new Map([
        ['zm-bo1234', {code: 'zm-bo1234', game: 'bo1', mode: 'zm', mode_label: 'Zombies', status: 'waiting', alone: false, host_user_id: 'u-2', match_seq: 0, max_players: 4, settings: labelBo1({mode: 'zm', map: 'zombie_theater', gametype: 'zclassic', max_players: 4}), members: [mem('u-2', 'Bo', true)], banned: new Set()}],
        ['mp-host01', {code: 'mp-host01', game: 'bo1', mode: 'mp', mode_label: 'Multiplayer', status: 'waiting', alone: false, host_user_id: USER.id, match_seq: 0, max_players: 18, settings: labelBo1({mode: 'mp', map: 'mp_nuked', gametype: 'tdm', max_players: 18, bots: 9, bot_difficulty: 'normal'}), members: [mem(USER.id, 'Ann Example', true)], banned: new Set()}],
      ]),
      mw3: new Map([['mw3-dome-bo1234', {code: 'mw3-dome-bo1234', game: 'mw2', status: 'waiting', host_user_id: 'u-2', match_seq: 0, max_players: 8, settings: {map: 'mp_dome', map_label: 'Dome', mode: 'war', mode_label: 'Team Deathmatch', bots: 6, bot_skill: 'normal', bot_skill_label: 'Normal'}, members: [mem('u-2', 'Bo', true)], banned: new Set()}]]),
      halo: new Map([['blood-bo1234', {code: 'blood-bo1234', game: 'halo-ce', status: 'waiting', host_user_id: 'u-2', match_seq: 0, max_players: 8, settings: {map: 'bloodgulch', map_label: 'Blood Gulch', gametype: 'slayer', gametype_label: 'Slayer', bots_count: 6, bots_skill: 'normal', bots_teams: 'even'}, members: [mem('u-2', 'Bo', true)], banned: new Set(), server: {online: true, tick_ms_avg: 0.7}}]]),
      openbf: new Map([['tat2-bo1234', {code: 'tat2-bo1234', game: 'openbf', status: 'waiting', host_user_id: 'u-2', match_seq: 0, max_players: 8, compatible: true, settings: {map: 'tat2', map_label: 'Tatooine: Mos Eisley', game: 'bf2', era: 'gcw', era_label: 'Galactic Civil War', mode: 'con', mode_label: 'Conquest', bots: 16, difficulty: 'normal', cheats: false, awards: true, build_id: null, protocol: 13}, members: [mem('u-2', 'Bo', true)], banned: new Set()}]]),
      h1: new Map([['h1-ann123', {code: 'h1-ann123', game: 'h1', status: 'waiting', host_user_id: USER.id, match_seq: 0, max_players: 12, all_ready: true, launch: null, settings: {map: 'mp_crash', map_label: 'Crash', gametype: 'war', gametype_label: 'Team Deathmatch', bots_count: 10, bot_difficulty: 1, bot_difficulty_label: 'Regular', max_clients: 12, score_limit: 75, time_limit: 10, bots_autofill: true}, members: [mem(USER.id, 'Ann Example', true)], banned: new Set(), fridge: {connected: true, files: []}}]]),
    };
  };
  const mutateRoom = (pathname, kind) => {
    const m = /^\/arcade\/(bo1|mw3|mw2|halo|openbf|h1)\/([^/?#]+)/.exec(pathname);
    const map = m && st.rooms[m[1] === 'mw2' ? 'mw3' : m[1]], room = map?.get(decodeURIComponent(m[2]));
    if (!room) return null;
    if (kind === 'gone' || (kind === 'host-leaves' && room.host_user_id !== USER.id)) {map.delete(room.code); return `${kind}:${room.code}`;}
    if (kind === 'kicked' && room.host_user_id !== USER.id) {room.banned.add(USER.id); room.members = room.members.filter(x => x.user_id !== USER.id); return `kicked:${room.code}`;}
    if (kind === 'full' && room.host_user_id !== USER.id) {room.members = room.members.filter(x => x.user_id !== USER.id); while (room.members.length < room.max_players) room.members.push(mem(`u-p${++st.fseq}`, `P${st.fseq}`, false)); return `full:${room.code}`;}
    if (room.members.length < room.max_players) {room.members.push(mem(`u-f${++st.fseq}`, `Friend ${st.fseq}`, false)); return `friend-joins:${room.code}`;}
    return null;
  };
  async function handler(req, res) {
    const url = new URL(req.url, 'http://api'), chunks = [];
    for await (const c of req) chunks.push(c);
    const send = (s, type, body) => res.writeHead(s, {'Content-Type': type, 'Access-Control-Allow-Origin': st.base || '*', 'Access-Control-Allow-Headers': '*, Authorization', 'Access-Control-Allow-Methods': '*'}).end(body);
    const json = (v, s = 200) => send(s, 'application/json', JSON.stringify(v));
    if (req.method === 'OPTIONS') return send(204, 'text/plain');
    if (url.pathname === '/favicon.ico') return send(204, 'image/x-icon');
    if (url.pathname.startsWith('/art/')) return send(200, 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#36648b"/></svg>');
    if (/^\/arcade\/(frame|w\/|bo1\/web)/.test(url.pathname)) return send(200, 'text/html', '<!doctype html><title>Made-up game</title><p>Game</p>');
    if (url.pathname.startsWith('/auth/v1/authorize')) return send(200, 'text/html', '<!doctype html><title>Made-up sign-in</title>');
    if (url.pathname.startsWith('/auth/v1/')) return json(url.pathname.endsWith('/user') ? USER : {});
    if (url.pathname === '/account') return json({user_id: USER.id, display_name: 'Ann Example', avatar_url: null, email: USER.email});
    if (url.pathname === '/account/connections') return json({connections: []});
    if (url.pathname === '/fridge/library') return json({items: []});
    if (!url.pathname.startsWith('/arcade/')) return json({});
    if (st.fault === 'drop') {req.socket.destroy(); return;}
    if (st.fault === 'slow') await sleep(3000);
    if (st.fault === '500') return json({detail: 'Simulated server error'}, 500);
    if (st.fault === '401') return json({detail: 'Session expired'}, 401);
    const sub = url.pathname.slice(8), body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}, origin = `http://${req.headers.host}`;
    const [game, area, code, action] = sub.split('/'), map = st.rooms[game];
    if (map && area === 'rooms') {
      if (!code && req.method === 'GET') return json({rooms: [...map.values()].map(r => ser(game, r, origin))});
      if (!code && req.method === 'POST') {
        if (game !== 'h1' && [...map.values()].some(r => r.host_user_id === USER.id)) return json({detail: 'You already host a room. Close it first.'}, 409);
        st.stats.rooms += 1;
        const id = `${body.mode || game}-w${++st.seq}`, settings = game === 'bo1' ? labelBo1(body) : {...body};
        const created = {code: id, game: game === 'mw3' ? 'mw2' : game, mode: settings.mode, mode_label: settings.mode_label, status: 'waiting', alone: false, host_user_id: USER.id, match_seq: 0, max_players: settings.max_players || 8, compatible: true, all_ready: true, launch: null, settings, members: [mem(USER.id, 'Ann Example', true)], banned: new Set(), server: {online: true, tick_ms_avg: 0.7}, fridge: {connected: true, files: []}};
        map.set(id, created); return json(ser(game, created, origin));
      }
      const room = code && /^[a-z0-9][a-z0-9-]{3,31}$/.test(code) ? map.get(code) : null;
      if (!room) return json({detail: 'Room not found or closed.'}, 404);
      if (req.method === 'GET' && !action) {
        if (room.banned.has(USER.id)) return json({detail: 'The host removed you from this room.'}, 403);
        if (!room.members.some(m => m.user_id === USER.id)) {if (room.members.length >= room.max_players) return json({detail: 'This room is full.'}, 409); room.members.push(mem(USER.id, 'Ann Example', false));}
        return json(ser(game, room, origin));
      }
      if (req.method === 'PATCH' && !action) {
        if (room.host_user_id !== USER.id) return json({detail: 'Only the room host can do that.'}, 403);
        room.settings = game === 'bo1' ? labelBo1({...room.settings, ...body}) : {...room.settings, ...body};
        if (room.settings.max_players) room.max_players = room.settings.max_players;
        if (game === 'bo1') {room.mode = room.settings.mode; room.mode_label = room.settings.mode_label;}
        return json(ser(game, room, origin));
      }
      if (action === 'close' || (action === 'leave' && room.host_user_id === USER.id)) {map.delete(code); return json({closed: true, left: true});}
      if (action === 'leave') {room.members = room.members.filter(m => m.user_id !== USER.id); return json({left: true, closed: false});}
      if (action === 'kick') {if (body.ban) room.banned.add(body.user_id); room.members = room.members.filter(m => m.user_id !== body.user_id); return json(ser(game, room, origin));}
      if (action === 'start') {room.status = 'in_progress'; room.alone = url.searchParams.get('alone') === '1'; room.match_seq += 1; return json(ser(game, room, origin));}
      if (action === 'launch') {st.stats.launches += 1; return json(ser(game, room, origin));}
      return json(ser(game, room, origin));
    }
    if (sub === 'sessions' || sub === 'guest/sessions') st.stats.sessions += 1;
    return json(reply(req.method, sub, url.searchParams, body, origin) || {});
  }
  reset();
  return {state: st, reset, mutateRoom, handler};
}

function installProbe() {
  const seen = el => el.checkVisibility?.({opacityProperty: true, visibilityProperty: true}) && el.getClientRects().length > 0;
  const lbl = el => (el.getAttribute('aria-label') || el.innerText || el.title || el.placeholder || el.name || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  const selLbl = el => (el.closest('label')?.querySelector('span')?.textContent || el.getAttribute('aria-label') || el.name || '').trim();
  const CTRL = 'button:not([disabled]),a[href],[role=tab]:not([data-disabled]),[role=radio]:not([data-disabled]),[role=checkbox]:not([data-disabled]),summary,select:not([disabled])';
  const INP = 'input:not([disabled]):not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]),textarea:not([disabled])';
  const isPlay = el => el.tagName === 'BUTTON' && el.getAttribute('role') !== 'tab' && !/^Play now$/i.test(lbl(el)) && /^(Play\b|Open the game)/i.test(lbl(el));
  const ctrls = () => [...document.querySelectorAll(CTRL)].filter(e => seen(e) && lbl(e) !== 'Fullscreen' && (!e.matches('a[href]') || (e.origin === location.origin && !e.target && e.pathname.startsWith('/arcade'))));
  window.__walkErrors = [];
  window.addEventListener('unhandledrejection', e => window.__walkErrors.push(`unhandled rejection: ${e.reason?.message || e.reason}`));
  window.walkProbe = {
    inspect() {
      const text = document.querySelector('#root')?.innerText.trim() || '';
      const activeTab = document.querySelector('[role=tab][aria-selected=true]')?.textContent?.trim() || '';
      const picks = (!activeTab || activeTab === 'Play') ? [...[...document.querySelectorAll('[role=radio][aria-checked=true],[data-checked][role=radio]')].filter(e => seen(e) && !e.closest('details')).map(e => `r:${lbl(e)}`), ...[...document.querySelectorAll('select')].filter(e => seen(e) && !e.closest('details')).map(e => `s:${selLbl(e)}=${e.value}`)].sort().join('|') : '';
      const playEl = document.querySelector('button.cod-play');
      const playDisabled = Boolean(playEl && seen(playEl) && playEl.disabled && !/Waiting for|solo game/i.test(text));
      return {url: location.href, blank: !document.querySelector('.kids-frame, iframe') && text.length < 15, overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth), loading: Boolean(document.querySelector('.arcade-skel, .is-opening')) || /^(Opening|Loading|Starting|Joining|Checking)\b.*…$/im.test(text), playDisabled, controls: ctrls().map((el, i) => ({i, label: lbl(el), play: isPlay(el)})), inputs: [...document.querySelectorAll(INP)].filter(seen).map((el, i) => ({i, label: lbl(el)})), alerts: [...document.querySelectorAll('[role=alert]')].filter(seen).map(el => el.innerText.trim()).filter(Boolean), picks, errors: window.__walkErrors.splice(0)};
    },
    act(kind, idx, val) {
      if (kind === 'type') {const el = [...document.querySelectorAll(INP)].filter(seen)[idx]; if (!el) return null; el.focus(); Object.getOwnPropertyDescriptor(el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set.call(el, val); el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); return lbl(el);}
      const el = ctrls()[idx]; if (!el) return null; el.scrollIntoView({block: 'center', behavior: 'instant'});
      if (el.tagName === 'SELECT') {const opts = [...el.options].filter(o => !o.disabled && o.value !== el.value); if (!opts.length) return {skip: true}; el.value = opts[val % opts.length].value; el.dispatchEvent(new Event('change', {bubbles: true})); return {select: true, label: selLbl(el), value: el.value};}
      const b = el.getBoundingClientRect(); return {x: b.x + b.width / 2, y: b.y + b.height / 2, label: lbl(el), play: isPlay(el)};
    },
  };
}

async function runWalk(chrome, api, base, walkSeed, trace) {
  const rng = makeRng(walkSeed); api.reset();
  const signedIn = rng.next() < 0.9, startPath = rng.next() < 0.6 ? rng.pick(BO1_STARTS) : rng.pick(OTHER_STARTS);
  const errors = [], fails = []; let faultLeft = 0, expecting4xx = false;
  const send = await chrome.tab(({method, params}) => {
    if (method === 'Inspector.targetCrashed') errors.push('tab crashed');
    if (method === 'Runtime.exceptionThrown') errors.push(`exception: ${(params.exceptionDetails.exception?.description || params.exceptionDetails.text).split('\n')[0]}`);
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {const msg = params.args.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 200); if (!/Failed to load resource|net::ERR_/.test(msg) || (api.state.fault === 'ok' && !expecting4xx)) errors.push(`console.error: ${msg}`);}
    if (method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', {accept: false}).catch(() => {});
  });
  const evalJs = async expr => (await send('Runtime.evaluate', {expression: expr, awaitPromise: true, returnByValue: true}).catch(() => ({}))).result?.value;
  const isGameUrl = u => /\/arcade\/(bo1\/web|w\/|frame)|\/auth\/v1\/authorize/.test(u || '');
  const clickAt = async (x, y, n = 1) => {await send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y, button: 'none', clickCount: 0}); for (let c = 1; c <= n; c += 1) {await send('Input.dispatchMouseEvent', {type: 'mousePressed', x, y, button: 'left', clickCount: c}); await send('Input.dispatchMouseEvent', {type: 'mouseReleased', x, y, button: 'left', clickCount: c});}};
  const setWidth = async w => {await send('Emulation.setDeviceMetricsOverride', {width: w, height: w === 360 ? 800 : 900, deviceScaleFactor: 1, mobile: w === 360}); await send('Emulation.setTouchEmulationEnabled', {enabled: w === 360});};
  try {
    await Promise.all(['Page', 'Runtime', 'Network'].map(d => send(`${d}.enable`)));
    await send('Emulation.setFocusEmulationEnabled', {enabled: true});
    await send('Page.addScriptToEvaluateOnNewDocument', {source: `(${installProbe})()`});
    await setWidth(rng.pick(WIDTHS));
    await send('Page.navigate', {url: base + '/arcade'}); await sleep(80);
    if (signedIn) await evalJs(`localStorage.setItem('sb-127-auth-token', ${JSON.stringify(JSON.stringify(session()))})`);
    await send('Page.navigate', {url: base + startPath}); trace.push(`start ${startPath} signedIn=${signedIn}`);
    const waitHealthy = async (ms = 12_000) => {for (const end = performance.now() + ms; performance.now() < end; await sleep(40)) {const st = await evalJs('window.walkProbe?.inspect()'); if (st && (isGameUrl(st.url) || (!st.loading && !st.playDisabled && st.controls.length > 0 && !st.blank))) return st;} return evalJs('window.walkProbe?.inspect()');};
    await waitHealthy(4000);
    for (let step = 1; step <= STEPS && !fails.length; step += 1) {
      if (faultLeft > 0 && --faultLeft === 0) {api.state.fault = 'ok'; trace.push(`${step}a fault=ok`);}
      const before = await evalJs('window.walkProbe?.inspect()');
      if (!before || (!isGameUrl(before.url) && !new URL(before.url).pathname.startsWith('/arcade'))) {await send('Page.navigate', {url: base + startPath}); await sleep(150); continue;}
      let desc = ''; const r = rng.next();
      if (isGameUrl(before.url)) {
        desc = 'back-from-game'; await evalJs('history.back()'); await sleep(150);
        const back = await waitHealthy(1500);
        if (!back || back.loading || back.playDisabled || !back.controls.length) fails.push(`step ${step} (${desc}): lobby not immediately usable after Back`);
      } else if (r < 0.44 && before.controls.length) {
        const target = await evalJs(`window.walkProbe?.act('ctrl', ${rng.int(before.controls.length)}, ${rng.int(10)})`);
        if (target && !target.skip) {
          const pre = {...api.state.stats}, failing = api.state.fault === '500' || api.state.fault === 'drop', dbl = r >= 0.34;
          if (target.select) desc = `select ${target.label}=${target.value}`;
          else {desc = `${dbl ? 'dblclick' : 'click'} "${target.label}"`; await clickAt(target.x, target.y, dbl ? 2 : 1);}
          await sleep(target.play ? 300 : 50);
          if (target.play && !dbl) {
            if (api.state.stats.rooms - pre.rooms > 1) fails.push(`step ${step} (${desc}): created ${api.state.stats.rooms - pre.rooms} rooms`);
            if (api.state.stats.launches - pre.launches > 1 || api.state.stats.sessions - pre.sessions > 1) fails.push(`step ${step} (${desc}): started >1 launch`);
            if (failing) {
              await sleep(200); const errSt = await evalJs('window.walkProbe?.inspect()');
              if (errSt && !isGameUrl(errSt.url) && !errSt.alerts.length) fails.push(`step ${step} (${desc}): failed Play showed no error`);
              api.state.fault = 'ok'; faultLeft = 0;
              const rec = await waitHealthy(12_000);
              if (!rec || (!isGameUrl(rec.url) && !rec.controls.find(c => c.play))) fails.push(`step ${step} (${desc}): Play stayed unusable after failure`);
            }
          }
        }
      } else if (r < 0.56 && before.inputs.length) {
        const val = rng.pick(['', 'a'.repeat(300), '🎮🔥💀', `${base}/arcade/bo1/zm-bo1234`]);
        const name = await evalJs(`window.walkProbe?.act('type', ${rng.int(before.inputs.length)}, ${JSON.stringify(val)})`);
        expecting4xx = true; desc = `type "${name}"=${val.slice(0, 24)}`;
      } else if (r < 0.66) {
        const key = rng.pick(KEYS); desc = `key ${key}`;
        await send('Input.dispatchKeyEvent', {type: 'keyDown', key, code: key}); await send('Input.dispatchKeyEvent', {type: 'keyUp', key, code: key});
      } else if (r < 0.78) {
        const nav = rng.pick(['back', 'forward', 'reload']); desc = `nav ${nav}`;
        if (nav === 'reload') {
          const chk = api.state.fault === 'ok' && before.picks && /^\/arcade\/(bo1|mw3|mw2|halo|openbf|h1)(\/|$)/.test(new URL(before.url).pathname);
          await sleep(150); const pre = chk ? (await evalJs('window.walkProbe?.inspect()'))?.picks : '';
          await send('Page.reload'); await sleep(200);
          const aft = await waitHealthy(12_000);
          if (chk && pre && aft && aft.url === before.url && aft.picks && aft.picks !== pre) fails.push(`step ${step} (reload): picks changed [${pre}] -> [${aft.picks}]`);
        } else await evalJs(nav === 'back' ? 'history.back()' : 'history.forward()');
      } else if (r < 0.85) {const w = rng.pick(WIDTHS); desc = `resize ${w}`; await setWidth(w);}
      else if (r < 0.93) {api.state.fault = rng.pick(FAULTS); faultLeft = api.state.fault === 'slow' ? 1 : 1 + rng.int(2); desc = `fault ${api.state.fault}`;}
      else {const mut = api.mutateRoom(new URL(before.url).pathname, rng.pick(MUTATIONS)); if (mut) {expecting4xx = true; desc = `room ${mut}`;}}
      if (desc) trace.push(`${step}. ${desc}`);
      await sleep(40);
      const st = api.state.fault === 'ok' ? await waitHealthy(12_000) : await evalJs('window.walkProbe?.inspect()');
      if (st?.errors?.length) errors.push(...st.errors);
      if (errors.length) fails.push(`step ${step} (${desc}): ${errors.splice(0).join('; ')}`);
      if (st && !isGameUrl(st.url) && new URL(st.url).pathname.startsWith('/arcade')) {
        if (st.blank) fails.push(`step ${step} (${desc}): blank at ${st.url}`);
        if (st.overflow > 1) fails.push(`step ${step} (${desc}): overflow ${st.overflow}px at ${st.url}`);
        if (api.state.fault === 'ok' && (st.loading || st.playDisabled || !st.controls.length)) fails.push(`step ${step} (${desc}): stuck 12s (loading=${st.loading}, playDisabled=${st.playDisabled}, controls=${st.controls.length}) at ${st.url}`);
      }
    }
    return {seed: walkSeed, startPath, signedIn, fails, trace};
  } finally {await send.close();}
}

if (!existsSync(join(DIST, 'index.html'))) throw new Error('Run npm run build first.');
const began = performance.now(); if (flags.log) await writeFile(flags.log, '');
const logLine = async line => {if (flags.log) await appendFile(flags.log, line + '\n'); else console.log(line);};
const chrome = await openChrome(CHROME, {prefix: 'arcade-walk-', timeoutMs: 40_000});
const servers = [], seeds = Array.from({length: WALKS}, (_, i) => START + i), results = [];
try {
  await Promise.all(Array.from({length: TABS}, async () => {
    const api = createApi(), apiSrv = await listen((req, res) => api.handler(req, res).catch(() => res.writeHead(500).end()));
    const pageSrv = await listen(pages(apiSrv.origin)); api.state.base = pageSrv.origin; servers.push(apiSrv, pageSrv);
    while (seeds.length) {
      const s = seeds.shift(), trace = [];
      const res = await runWalk(chrome, api, pageSrv.origin, s, trace).catch(e => ({seed: s, fails: [`harness: ${e.message}`], trace}));
      results.push(res);
      if (res.fails.length || SINGLE || flags.verbose) {
        await logLine(`seed=${s} ${res.fails.length ? 'FAIL' : 'OK'} (${res.startPath || ''})`);
        for (const f of res.fails) await logLine(`  ! ${f}`);
        if (SINGLE || flags.verbose) await logLine(`  trace: ${trace.join(' | ')}`);
      }
    }
  }));
} finally {await chrome.close(); for (const {server} of servers) {server.closeAllConnections(); server.close();}}
const failed = results.filter(r => r.fails.length);
await logLine(`Done: ${results.length} walks, ${failed.length} failed in ${Math.round((performance.now() - began) / 1000)}s`);
process.exitCode = failed.length ? 1 : 0;
