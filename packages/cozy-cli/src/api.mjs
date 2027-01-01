import {readFileSync} from 'node:fs';
import {CliError} from './result.mjs';

export const DEFAULT_API = 'https://api.cozycommons.dev';
export const API_OPTIONS = {api: {type: 'string'}, 'token-file': {type: 'string'}};
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const WAIT_MS = 15_000;

export function safeUrl(raw, name) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError('INVALID', `${name} is not a URL.`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    throw new CliError('INVALID', `${name} must use https:// (http:// is allowed only for loopback).`);
  }
  if (url.username || url.password) throw new CliError('INVALID', `${name} must not hold a password.`);
  return url;
}

function readToken({'token-file': file}, env, area) {
  const path = file || env.COZY_TOKEN_FILE || env.COZY_PERF_TOKEN_FILE;
  if (!path) {
    const perf = env.COZY_PERF_TOKEN || env.COZY_PERF_KEY;
    return area === 'perf' ? perf || env.COZY_TOKEN : env.COZY_TOKEN || perf;
  }
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    throw new CliError('AUTH_ERROR', 'The token file could not be read.');
  }
}

export function apiBase(raw) {
  return safeUrl(raw, '--api').href.replace(/[?#].*$/, '').replace(/\/+$/, '');
}

export function connection(values, {env, store, area}, optional = false) {
  const explicit = readToken(values, env, area);
  const raw = values.api || (area === 'perf' && env.COZY_PERF_URL);
  const offline = optional && area === 'perf' && !raw;
  let stored;
  if (explicit === undefined) {
    try {
      stored = store?.load();
    } catch (error) {
      if (offline && error.verdict === 'AUTH_ERROR') return null;
      throw error;
    }
    if (offline && !stored?.scopes?.includes('perf:read')) return null;
  }
  const base = raw || stored?.api || (area !== 'perf' && DEFAULT_API);
  if (!base) return null;
  const api = apiBase(base);
  const token = explicit ?? (stored?.api === api ? stored.token : '');
  if (!token && area !== 'perf') throw new CliError('AUTH_ERROR', 'Run cozy auth login for this API first.');
  return {api, token};
}

export function openApi(values, deps, optional = true) {
  const config = connection(values, deps, optional);
  return config && apiClient(config, deps);
}

export function apiClient({api: base, token}, {fetch, area}) {
  if (/[^\x21-\x7e]/.test(token)) throw new CliError('AUTH_ERROR', 'The token holds a space or a character that a header cannot.');

  // null means the server has no such route or thing.
  return async function get(path, query = {}, {waitMs = WAIT_MS, read = JSON.parse, method = 'GET', json} = {}) {
    const url = new URL(base + path);
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null) url.searchParams.set(key, value);
    let response;
    let body;
    try {
      response = await fetch(url, {
        method, redirect: 'error',
        ...(json === undefined ? {} : {body: JSON.stringify(json)}),
        signal: AbortSignal.timeout(waitMs),
        headers: {...(json === undefined ? {} : {'Content-Type': 'application/json'}), Accept: 'application/json', 'User-Agent': 'cozy-cli', ...(token ? {Authorization: `Bearer ${token}`} : {})},
      });
      body = await response.text();
    } catch (error) {
      const why = error?.name === 'TimeoutError' ? `gave no answer in ${waitMs / 1000} s` : 'could not be reached';
      throw new CliError('INCONCLUSIVE', `${url.host} ${why}.`, {retryable: true});
    }
    if (response.status === 401 || response.status === 403) {
      throw new CliError('AUTH_ERROR', token ? `${url.host} refused the token (HTTP ${response.status}).` : `${url.host} needs a token.`, {
        hint: area !== 'perf' ? 'Run cozy auth login with the required scopes.' : 'Set COZY_PERF_TOKEN, or pass --token-file with a file that holds the token of a Commons admin.',
      });
    }
    if (response.status === 404) {
      if (area === 'perf') return null;
      throw new CliError('INVALID', 'No such API endpoint or resource.');
    }
    if (response.status === 410 && area === 'auth') throw new CliError('AUTH_ERROR', 'Sign-in expired. Start again.');
    if (response.status === 400 || response.status === 422) throw new CliError('INVALID', `${url.host} did not accept the request (HTTP ${response.status}).`);
    if (response.status === 410) throw new CliError('INCONCLUSIVE', `${url.host} no longer has that day.`);
    if (!response.ok) throw new CliError('INCONCLUSIVE', `${url.host} answered HTTP ${response.status}.`, {retryable: response.status >= 500});
    try {
      return read(body, response.headers);
    } catch {
      throw new CliError('INCONCLUSIVE', `${url.host} did not answer with JSON.`);
    }
  };
}

export function needApi(values, deps) {
  const get = openApi(values, deps, false);
  if (!get) throw new CliError('INVALID', 'Say which API to ask: pass --api <url> or set COZY_PERF_URL.');
  return get;
}
