import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {API_OPTIONS, apiClient, connection, needApi} from './api.mjs';
import {run} from './child.mjs';
import {CliError, redact} from './result.mjs';

const PACKAGE = '/arcade/package';
const DRY_RUN = {'dry-run': {type: 'boolean'}};
const RELEASE = {...API_OPTIONS, ...DRY_RUN, tag: {type: 'string'}, 'base-gh-release': {type: 'string'}};
const POST = {method: 'POST', waitMs: 15 * 60_000};

async function versions({values}, deps) {
  const data = await needApi(values, deps)(PACKAGE + '/versions');
  return {data, text: data.versions.length ? data.versions.map(row =>
    [row.active ? 'active' : 'staged', row.digest, row.published_at].join('  ')) : ['No stored versions.']};
}

async function status(args, deps) {
  const health = await needApi(args.values, deps)('/health');
  const {data} = await versions(args, deps);
  return {data: {health, ...data}, text: [`Health: ${health.status ?? 'OK'}`, `Active: ${data.active || 'none'}`]};
}

async function rollback({values, positionals: [digest]}, deps) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new CliError('INVALID', 'Expected a 64-character package digest.');
  const dry_run = Boolean(values['dry-run']);
  const data = await needApi(values, deps)(PACKAGE + '/activate', {}, {...POST, json: {digest, dry_run}});
  return {data, text: [`${dry_run ? 'Validated' : 'Activated'} ${digest}`]};
}

async function prune({values}, deps) {
  const keep_recent = Number(values.keep ?? 2);
  if (!Number.isInteger(keep_recent) || keep_recent < 0 || keep_recent > 20 || values.keep === '') {
    throw new CliError('INVALID', '--keep must be an integer from 0 to 20.');
  }
  const dry_run = Boolean(values['dry-run']);
  const data = await needApi(values, deps)(PACKAGE + '/prune', {keep_recent, dry_run}, POST);
  return {data, text: [`${dry_run ? 'Would prune' : 'Pruned'} ${data.pruned_versions.length} versions.`]};
}

function childEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^COZY_(PERF_)?(TOKEN(_FILE)?|KEY)$/.test(name)));
}

function failure(operation, result) {
  const tail = redact(result.stderr).trim().slice(-500);
  throw new CliError('INCONCLUSIVE', operation + ' failed.' + (tail ? '\n' + tail : ' Check the sibling checkout, build tools and GitHub access.'));
}

async function sdk(deps, script, args, env = childEnv(deps.env)) {
  const result = await (deps.run ?? run)(deps.paths.python, [script, ...args], {cwd: dirname(script), env});
  if (result.status !== 0) failure('Arcade SDK', result);
  return result.stdout;
}

function tagName(tag) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(tag) || tag.includes('..') || tag === 'latest') {
    throw new CliError('INVALID', 'Use a specific release tag without paths.');
  }
  return tag;
}

async function authorize(request, activate) {
  const user = await request('/cli/auth/whoami');
  const scopes = Array.isArray(user.scopes) ? user.scopes : [];
  if (user.role !== 'admin' || !(user.auth_type === 'jwt' ||
      scopes.includes('arcade:release') || (!activate && scopes.includes('arcade:stage')))) {
    throw new CliError('AUTH_ERROR', 'This operation requires an admin with ' + (activate ? 'arcade:release' : 'arcade:stage or arcade:release') + '.');
  }
}

function gameIds(games) {
  if (!Array.isArray(games) || games.some(game => typeof game?.id !== 'string' || !game.id)) {
    throw new CliError('INCONCLUSIVE', 'Could not verify the package game list.');
  }
  return games.map(game => game.id);
}

async function checkGames(request, games, allowed) {
  const next = new Set(gameIds(games));
  const {active, versions} = await request(PACKAGE + '/versions');
  if (active === null) return;
  const live = versions?.find(version => version.digest === active && version.active);
  const missing = gameIds(live?.games).filter(id => !next.has(id) && !allowed.includes(id));
  if (missing.length) {
    throw new CliError('INVALID', 'Missing live games: ' + missing.join(', '), {
      hint: 'Pass --allow-drop <id> for each intentional removal.',
    });
  }
}

function builtDigest(output) {
  const digest = /^Built .+ \(\d+ bytes, sha256=([0-9a-f]{64})\)$/m.exec(output)?.[1];
  if (!digest) throw new CliError('INCONCLUSIVE', 'The SDK did not report the archive SHA-256.');
  return digest;
}

async function install(request, sha256, tag, {activate, allowPrerelease = false, allowed = []}) {
  const json = {tag, sha256, activate, allow_prerelease: allowPrerelease};
  const send = dry_run => request(PACKAGE + '/github', {}, {...POST, json: {...json, dry_run}});
  if (activate) {
    const validation = await send(true);
    if (validation.dry_run !== true || validation.digest !== sha256) {
      throw new CliError('INCONCLUSIVE', 'The API did not validate the expected digest.');
    }
    await checkGames(request, validation.games, allowed);
  }
  const data = await send(false);
  if (data.digest !== sha256 || data.active !== activate || data.staged !== !activate || (!activate && !data.preview_url)) {
    throw new CliError('INCONCLUSIVE', 'The API did not confirm the requested package state. Check cozy arcade status.');
  }
  return {data, text: [`${activate ? 'Activated' : 'Staged'} ${tag}  ${sha256}`, ...(!activate ? [data.preview_url] : [])]};
}

// The SDK only runs these checks with --gh-release, which can overwrite an existing asset.
const CHECK_SOURCE = `
import json, sys
from cd_main import DEFAULT_GH_REPO
from commons_package import ensure_main_checkout, ensure_main_base_release
allow = sys.argv[1] == "prerelease"
source = ensure_main_checkout(allow_non_main=allow)
if sys.argv[2]:
    ensure_main_base_release(sys.argv[2], DEFAULT_GH_REPO, allow_non_main=allow)
print(json.dumps({"repo": DEFAULT_GH_REPO, "commit": source["commit"]}))
`;

async function releaseSource(deps, tag, prerelease, base) {
  const options = {cwd: dirname(deps.paths.release), env: childEnv(deps.env)};
  const execute = deps.run ?? run;
  const source = await execute(deps.paths.python, ['-c', CHECK_SOURCE, prerelease ? 'prerelease' : 'main', base], options);
  if (source.status !== 0) failure('Checkout validation', source);
  const {repo, commit} = JSON.parse(source.stdout);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new CliError('INVALID', 'Could not identify the Arcade checkout.');
  }
  const gh = (...args) => execute('gh', ['release', ...args, '--repo', repo], options);
  const view = await gh('view', tag);
  if (view.status === 0) throw new CliError('INVALID', 'Release already exists. Choose an unused tag.');
  if (view.status !== 1 || !/^(?:gh: )?release not found$/i.test(view.stderr?.trim())) failure('GitHub release lookup', view);
  return async archive => {
    const args = ['create', tag, archive, '--title', tag, '--notes', 'Arcade build ' + commit];
    if (prerelease) args.push('--prerelease');
    else args.push('--target', commit);
    const created = await gh(...args);
    if (created.status !== 0) failure('GitHub release creation', created);
  };
}

const release = activate => async ({values}, deps) => {
  const request = needApi(values, deps);
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  const tag = tagName(values.tag ?? (activate ? 'v' : 'stage-') + stamp);
  if (!activate && !tag.startsWith('stage-')) throw new CliError('INVALID', 'Staging tags must begin with stage-.');
  const base = values['base-gh-release'] ? tagName(values['base-gh-release']) : '';
  const prerelease = !activate || Boolean(values['allow-non-main']);
  await authorize(request, activate);
  const create = await releaseSource(deps, tag, prerelease, base);
  const dir = await mkdtemp(join(tmpdir(), 'cozy-arcade-'));
  try {
    const archive = join(dir, 'cozy-arcade-' + tag + '.tar.gz');
    deps.note('Building ' + tag);
    const args = ['--out', archive];
    if (base) args.push('--base-gh-release', base);
    const digest = builtDigest(await sdk(deps, deps.paths.release, args));
    if (values['dry-run']) return {data: {dry_run: true, tag, digest}, text: [`Built locally ${tag}  ${digest}`]};
    await create(archive);
    return await install(request, digest, tag, {activate, allowPrerelease: activate && prerelease, allowed: values['allow-drop']});
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
};

async function cd({values}, deps) {
  const config = connection(values, deps);
  const request = apiClient(config, deps);
  await authorize(request, true);
  const script = deps.paths.cd;
  const help = await sdk(deps, script, ['--help']);
  const native = help.includes('--via-cozy-cli');
  const args = native ? ['--via-cozy-cli'] : [];
  if (help.includes('--no-activate')) args.push('--no-activate');
  else if (!values['dry-run'] && !values.seed) throw new CliError('INVALID', 'CD requires an SDK with --no-activate.');
  if (values['dry-run']) args.push('--dry-run');
  if (values.force) args.push('--force');
  if (values.seed) args.push('--seed-current');
  const env = childEnv(deps.env);
  if (native) {
    env.COZY_TOKEN = config.token;
    env.COZY_API_URL = config.api;
    if (help.includes('--api ')) args.push('--api', config.api);
  }
  const output = await sdk(deps, script, args, env);
  const summary = output.trim().split(/\n(?=\{)/).at(-1);
  let result;
  try {
    result = JSON.parse(summary);
  } catch {
    throw new CliError('INCONCLUSIVE', 'Missing CD result. Check the release status.');
  }
  const {action, tag, head_sha} = result;
  if (action === 'released' && !values.seed && !values['dry-run']) {
    return install(request, builtDigest(output), tagName(tag), {activate: true, allowed: values['allow-drop']});
  }
  return {data: {action, tag, head_sha}, text: [[action, tag, head_sha].filter(Boolean).join('  ')]};
}

const ALLOW_DROP = {'allow-drop': {type: 'string', multiple: true}};

export const ARCADE = {
  status: {takes: [], about: 'Show API health and live digest', run: status, options: API_OPTIONS},
  versions: {takes: [], about: 'List package versions', run: versions, options: API_OPTIONS},
  stage: {takes: [], about: 'Upload a prerelease for admin preview', run: release(false), options: RELEASE},
  publish: {takes: [], about: 'Upload, validate and activate a main release', run: release(true),
    options: {...RELEASE, ...ALLOW_DROP, 'allow-non-main': {type: 'boolean'}}},
  rollback: {takes: ['<digest>'], about: 'Activate a stored package', run: rollback, options: {...API_OPTIONS, ...DRY_RUN}},
  prune: {takes: [], about: 'Prune old versions', run: prune, options: {...API_OPTIONS, ...DRY_RUN, keep: {type: 'string'}}},
  cd: {takes: [], about: 'Run batched main delivery', run: cd,
    options: {...API_OPTIONS, ...DRY_RUN, ...ALLOW_DROP, force: {type: 'boolean'}, seed: {type: 'boolean'}}},
};
