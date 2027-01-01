import {spawn} from 'node:child_process';
import {chmod, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {main} from '../src/main.mjs';
import {EXIT} from '../src/result.mjs';

export const BIN = fileURLToPath(new URL('../bin/cozy.mjs', import.meta.url));

export async function cozy(args, {env = {}, ...given} = {}) {
  const text = {out: '', err: ''};
  const sink = (name) => ({write: (part) => { text[name] += part; }});
  const code = await main(['perf', ...args], {out: sink('out'), err: sink('err'), env, store: {load: () => null}, ...given});
  return {code, ...text};
}

// Every --json call in the tests goes through here, so the contract is checked for each command and each outcome.
export async function cozyJson(args, given) {
  const {code, out, err} = await cozy([...args, '--json'], given);
  const doc = JSON.parse(out);
  if (doc.exit_code !== code || EXIT[doc.verdict] !== code || doc.command !== `perf ${args[0]}`) throw new Error(`Broken contract: ${out}`);
  if (code !== 0 && code !== 1 && !doc.error && !doc.reason && !doc.report && !doc.result) throw new Error(`No reason given: ${out}`);
  return {...doc, code, err};
}

export const bin = (args, env = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, [BIN, ...args], {env: {PATH: process.env.PATH, ...env}, stdio: ['ignore', 'pipe', 'pipe']});
  const text = {out: '', err: ''};
  child.stdout.on('data', (part) => { text.out += part; });
  child.stderr.on('data', (part) => { text.err += part; });
  child.once('close', (code) => resolve({code, ...text}));
});

export async function serve(t, answer) {
  const asked = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock');
    let body = '';
    for await (const part of req) body += part;
    asked.push({path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization, method: req.method, body});
    const reply = await answer({url, req, body}) ?? {status: 404, json: {detail: 'Not Found'}};
    res.writeHead(reply.status ?? 200, {'Content-Type': reply.type ?? 'application/json', ...reply.headers});
    res.end(reply.body ?? JSON.stringify(reply.json ?? {}));
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return {url: `http://127.0.0.1:${server.address().port}`, asked};
}

export async function folder(t) {
  const path = await mkdtemp(join(tmpdir(), 'cozy-cli-test-'));
  t.after(() => rm(path, {recursive: true, force: true}));
  return path;
}

export async function program(t, name, source) {
  const path = join(await folder(t), name);
  await writeFile(path, source);
  await chmod(path, 0o755);
  return path;
}

export const TRACE = '4f3a91c07be2d568';
export const CODE = 'CZ-CJF7-A8W5';
export const report = (extra) => ({
  launch_id: 'l-1', at: '2026-12-20T10:00:00Z', game: 'bath-time', surface: 'kids', outcome: 'painted', duration_ms: 900, reloads: 0,
  cache: 'miss', request_id: `cz-${TRACE}-1`, trace: TRACE, photo_code: null, build: 'a'.repeat(40), package: null, error: null, ...extra,
});
const STATS = {
  launches: 40, sample_count: 36, sample_sufficient: true, stuck_count: 0, error_count: 0, rage_reload_count: 0,
  p99_ms: 2100, slo_p99_target_ms: 10_000, slo_met: true,
};
export const stats = (extra) => ({...STATS, ...extra});
const QUIET = {needs_attention: false, slo_breached_games: [], high_reload_games: [], high_stuck_games: []};

// The Commons API: no perf inbox, and the load report summary behind an admin token.
export const commons = (t, {newest = [], alerts = {}, games = {}, echo = true, token = 'admin-token'} = {}) => serve(t, ({url, req}) => {
  if (url.pathname !== '/arcade/telemetry/load') return null;
  if (req.headers.authorization !== `Bearer ${token}`) return {status: req.headers.authorization ? 403 : 401, json: {detail: 'no'}};
  const ask = Object.fromEntries(url.searchParams);
  const lines = newest.filter((line) => (!ask.game || line.game === ask.game) && (!ask.trace || line.trace?.startsWith(ask.trace)) && (!ask.build || line.build?.startsWith(ask.build)));
  return {json: {
    overall: stats(), alerts: {...QUIET, ...alerts}, games: ask.game ? {[ask.game]: games[ask.game]} : games, newest: lines.slice(0, Number(ask.limit || 8)),
    ...(echo ? {filters: {game: ask.game ?? null, trace: ask.trace ?? null, build: ask.build ?? null}} : {}),
  }};
});
export const signedIn = (api, extra) => ({env: {COZY_PERF_URL: api.url, COZY_PERF_TOKEN: 'admin-token'}, ...extra});
