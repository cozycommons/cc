import {spawn} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {hostname} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {API_OPTIONS, DEFAULT_API, apiBase, apiClient, needApi, safeUrl} from './api.mjs';
import {CliError} from './result.mjs';

const SCOPES = ['arcade:release', 'arcade:stage', 'perf:read'];
const POST = {method: 'POST'};

function openBrowser(url) {
  const [program, ...args] = process.platform === 'darwin' ? ['open'] :
    process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler'] : ['xdg-open'];
  const child = spawn(program, [...args, url], {detached: true, stdio: 'ignore'});
  child.on('error', () => {});
  child.unref();
}

async function login({values}, deps) {
  const api = apiBase(values.api || DEFAULT_API);
  const scopes = values.scope === undefined ? SCOPES : values.scope.split(',').map(scope => scope.trim());
  if (scopes.some(scope => !SCOPES.includes(scope))) throw new CliError('INVALID', 'Choose scopes from ' + SCOPES.join(', ') + '.');
  const label = values.name ?? hostname();
  const poll_secret = randomBytes(32).toString('base64url');
  const poll_token_hash = createHash('sha256').update(poll_secret).digest('hex');
  const request = apiClient({api, token: ''}, deps);
  const start = await request('/cli/auth/start', {}, {...POST, json: {label, scopes, poll_token_hash}});
  const verify = safeUrl(start.verify_url, 'Verification URL');
  if (!/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(start.user_code) ||
      verify.search || verify.pathname !== '/account' || verify.hash !== '#cli-approve?code=' + start.user_code ||
      !Number.isFinite(start.expires_in)) throw new CliError('AUTH_ERROR', 'Invalid sign-in challenge.');
  deps.err.write(`Check code ${start.user_code} at ${verify.href}\n`);
  if (!values['no-browser']) openBrowser(verify.href);
  const deadline = Date.now() + Math.min(600, start.expires_in) * 1000;
  while (Date.now() < deadline) {
    let result;
    try {
      result = await request('/cli/auth/poll', {}, {
        ...POST, waitMs: Math.max(1, Math.min(15_000, deadline - Date.now())),
        json: {challenge_id: start.challenge_id, poll_secret},
      });
    } catch (error) {
      if (!error.retryable) throw error;
      result = {status: 'pending'};
    }
    if (result.status === 'approved') {
      const {token, id, label, scopes, expires_at} = result;
      const details = {api, id, label, scopes, expires_at};
      const storage = deps.store.save({...details, token});
      return {data: {...details, storage}, text: [`Signed in as ${label} (${scopes.join(', ')}).`]};
    }
    if (result.status !== 'pending') throw new CliError('AUTH_ERROR', 'Sign-in denied.');
    await (deps.sleep ?? wait)(Math.min(3000, Math.max(0, deadline - Date.now())));
  }
  throw new CliError('AUTH_ERROR', 'Sign-in expired. Start again.');
}

async function status({values}, deps) {
  const data = await needApi(values, deps)('/cli/auth/whoami');
  return {data, text: [`${data.label || data.auth_type}  ${data.user_id}  ${data.role}`, data.scopes.join(', ')]};
}

async function keys({values}, deps) {
  const data = await needApi(values, deps)('/cli/tokens');
  return {data, text: data.tokens.length ? data.tokens.map(key =>
    [key.id, key.label, key.token_prefix, key.scopes.join(', '), key.revoked_at ? 'revoked' : key.last_used_at || 'never used'].join('  ')) : ['No CLI keys.']};
}

function revokeKey(request, id) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw new CliError('INVALID', 'Expected a key ID from cozy auth keys.');
  return request(`/cli/tokens/${id}/revoke`, {}, POST);
}

async function revoke({values, positionals: [id]}, deps) {
  await revokeKey(needApi(values, deps), id);
  return {data: {id}, text: [`Revoked ${id}.`]};
}

async function logout({values}, deps) {
  try {
    if (!values['local-only']) {
      const saved = deps.store.load();
      if (saved) await revokeKey(apiClient({...saved, api: apiBase(saved.api)}, deps), saved.id);
    }
  } catch (error) {
    throw new CliError(error.verdict ?? 'INCONCLUSIVE', 'Signed out locally. Could not confirm server revocation.', {
      hint: 'Check CLI & Automation Keys on your account page.',
    });
  } finally {
    deps.store.clear();
  }
  return {text: ['Signed out.']};
}

export const AUTH = {
  login: {takes: [], about: 'Approve a new CLI key in your browser', run: login,
    options: {api: API_OPTIONS.api, name: {type: 'string'}, scope: {type: 'string'}, 'no-browser': {type: 'boolean'}}},
  status: {takes: [], about: 'Show the current identity and scopes', run: status, options: API_OPTIONS},
  keys: {takes: [], about: 'List your automation keys', run: keys, options: API_OPTIONS},
  revoke: {takes: ['<id>'], about: 'Revoke the current key by ID', run: revoke, options: API_OPTIONS},
  logout: {takes: [], about: 'Revoke and forget the saved key', run: logout, options: {'local-only': {type: 'boolean'}}},
};
