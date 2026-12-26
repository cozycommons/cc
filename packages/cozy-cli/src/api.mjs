import {readFileSync} from 'node:fs';
import {CliError} from './result.mjs';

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

function readToken({'token-file': file}, env) {
  const path = file || env.COZY_PERF_TOKEN_FILE;
  if (!path) return env.COZY_PERF_TOKEN || env.COZY_PERF_KEY || '';
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    throw new CliError('AUTH_ERROR', 'The token file could not be read.');
  }
}

export function openApi(values, {env, fetch}) {
  const raw = values.api || env.COZY_PERF_URL;
  if (!raw) return null;
  const base = safeUrl(raw, values.api ? '--api' : 'COZY_PERF_URL').href.replace(/[?#].*$/, '').replace(/\/+$/, '');
  const token = readToken(values, env);
  if (/[^\x21-\x7e]/.test(token)) throw new CliError('AUTH_ERROR', 'The token holds a space or a character that a header cannot.');

  // null means the server has no such route or thing.
  return async function get(path, query = {}, {waitMs = WAIT_MS, read = JSON.parse} = {}) {
    const url = new URL(base + path);
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null) url.searchParams.set(key, value);
    let response;
    let body;
    try {
      response = await fetch(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(waitMs),
        headers: {Accept: 'application/json', 'User-Agent': 'cozy-cli', ...(token ? {Authorization: `Bearer ${token}`} : {})},
      });
      body = await response.text();
    } catch (error) {
      const why = error?.name === 'TimeoutError' ? `gave no answer in ${waitMs / 1000} s` : 'could not be reached';
      throw new CliError('INCONCLUSIVE', `${url.host} ${why}.`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new CliError('AUTH_ERROR', token ? `${url.host} refused the token (HTTP ${response.status}).` : `${url.host} needs a token.`, {
        hint: 'Set COZY_PERF_TOKEN, or pass --token-file with a file that holds the token of a Commons admin.',
      });
    }
    if (response.status === 404) return null;
    if (response.status === 400 || response.status === 422) throw new CliError('INVALID', `${url.host} did not accept the request (HTTP ${response.status}).`);
    if (response.status === 410) throw new CliError('INCONCLUSIVE', `${url.host} no longer has that day.`);
    if (!response.ok) throw new CliError('INCONCLUSIVE', `${url.host} answered HTTP ${response.status}.`);
    try {
      return read(body, response.headers);
    } catch {
      throw new CliError('INCONCLUSIVE', `${url.host} did not answer with JSON.`);
    }
  };
}

export function needApi(values, deps) {
  const get = openApi(values, deps);
  if (!get) throw new CliError('INVALID', 'Say which API to ask: pass --api <url> or set COZY_PERF_URL.');
  return get;
}
