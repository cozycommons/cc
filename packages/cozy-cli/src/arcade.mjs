import {dirname} from 'node:path';
import {API_OPTIONS, apiClient, connection, needApi} from './api.mjs';
import {run} from './child.mjs';
import {CliError} from './result.mjs';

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

async function sdk(deps, script, args, env = childEnv(deps.env)) {
  const result = await (deps.run ?? run)(deps.paths.python, [script, ...args], {cwd: dirname(script), env});
  if (result.status !== 0) throw new CliError('INCONCLUSIVE', 'Arcade SDK failed. Check the sibling checkout, build tools and GitHub access.');
  return result.stdout;
}

function tagName(tag) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(tag) || tag.includes('..') || tag === 'latest') {
    throw new CliError('INVALID', 'Use a specific release tag without paths.');
  }
  return tag;
}

async function install(request, output, tag, {activate, dryRun, allowPrerelease}) {
  const sha256 = /^Built .+ \(\d+ bytes, sha256=([0-9a-f]{64})\)$/m.exec(output)?.[1];
  if (!sha256) throw new CliError('INCONCLUSIVE', 'The SDK did not report the archive SHA-256.');
  const json = {tag, sha256, activate, allow_prerelease: allowPrerelease};
  const send = dry_run => request(PACKAGE + '/github', {}, {...POST, json: {...json, dry_run}});
  if (activate || dryRun) {
    const validation = await send(true);
    if (validation.dry_run !== true || validation.digest !== sha256) {
      throw new CliError('INCONCLUSIVE', 'The API did not validate the expected digest.');
    }
    if (dryRun) return {data: validation, text: [`Validated ${tag}  ${sha256}`]};
  }
  const data = await send(false);
  if (data.digest !== sha256 || data.active !== activate || data.staged !== !activate || (!activate && !data.preview_url)) {
    throw new CliError('INCONCLUSIVE', 'The API did not confirm the requested package state. Check cozy arcade status.');
  }
  return {data, text: [`${activate ? 'Activated' : 'Staged'} ${tag}  ${sha256}`, ...(!activate ? [data.preview_url] : [])]};
}

const release = activate => async ({values}, deps) => {
  const request = needApi(values, deps);
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  const tag = tagName(values.tag ?? (activate ? 'v' : 'stage-') + stamp);
  const allowPrerelease = Boolean(values['allow-non-main']);
  const args = [...(!activate || allowPrerelease ? ['--allow-non-main'] : []), '--gh-release', tag];
  if (values['base-gh-release']) args.push('--base-gh-release', tagName(values['base-gh-release']));
  deps.note(`Building and uploading GitHub release ${tag}`);
  const output = await sdk(deps, deps.paths.release, args);
  return install(request, output, tag, {activate, allowPrerelease, dryRun: Boolean(values['dry-run'])});
};

async function cd({values}, deps) {
  const config = connection(values, deps);
  const script = deps.paths.cd;
  const help = await sdk(deps, script, ['--help']);
  const native = help.includes('--via-cozy-cli');
  const args = [native ? '--via-cozy-cli' : '--no-activate'];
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
  if (!native && action === 'released' && !values.seed && !values['dry-run']) {
    return install(apiClient(config, deps), output, tagName(tag), {activate: true, allowPrerelease: false});
  }
  return {data: {action, tag, head_sha}, text: [[action, tag, head_sha].filter(Boolean).join('  ')]};
}

export const ARCADE = {
  status: {takes: [], about: 'Show API health and live digest', run: status, options: API_OPTIONS},
  versions: {takes: [], about: 'List package versions', run: versions, options: API_OPTIONS},
  stage: {takes: [], about: 'Upload a prerelease for admin preview', run: release(false), options: RELEASE},
  publish: {takes: [], about: 'Upload, validate and activate a main release', run: release(true),
    options: {...RELEASE, 'allow-non-main': {type: 'boolean'}}},
  rollback: {takes: ['<digest>'], about: 'Activate a stored package', run: rollback, options: {...API_OPTIONS, ...DRY_RUN}},
  prune: {takes: [], about: 'Prune old versions', run: prune, options: {...API_OPTIONS, ...DRY_RUN, keep: {type: 'string'}}},
  cd: {takes: [], about: 'Run batched main delivery', run: cd,
    options: {...API_OPTIONS, ...DRY_RUN, force: {type: 'boolean'}, seed: {type: 'boolean'}}},
};
