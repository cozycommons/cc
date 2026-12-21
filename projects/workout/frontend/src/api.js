import { getWorkoutAccount } from './workout/account.js';
import { accountEpoch } from './workout/queryCache.js';

const authFailureListeners = new Set();

export function subscribeAuthFailure(listener) {
  authFailureListeners.add(listener);
  return () => authFailureListeners.delete(listener);
}

export function notifyAuthFailure(failure) {
  for (const listener of authFailureListeners) listener(failure);
}

async function request(method, path, body, {
  signal, keepalive, account = getWorkoutAccount(), epoch = account && accountEpoch(account),
} = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (account) headers['X-Workout-Account'] = account;
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    redirect: 'manual',
    headers,
    signal,
    keepalive,
    ...(body == null ? {} : { body: JSON.stringify(body) }),
  });
  const isAuthRedirect = response.type === 'opaqueredirect' || response.redirected;
  const isAuthError = response.status === 401 || isAuthRedirect;
  if (isAuthError) {
    notifyAuthFailure({ accountId: account, epoch, status: response.status });
    throw Object.assign(new Error('Workout sign-in required.'), { status: response.status, isAuthError });
  }
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw Object.assign(new Error(error?.detail ? JSON.stringify(error.detail) : response.statusText), {
      status: response.status, isAuthError,
    });
  }
  if (response.status === 204) return null;
  const contentType = response.headers.get('Content-Type');
  if (!contentType || !/\b(?:application\/json|[\w.+-]+\+json)\b/i.test(contentType)) {
    throw Object.assign(new Error('Expected a JSON response.'), { status: response.status, isAuthError });
  }
  return response.json();
}

export const api = {
  request,
  get: (path, options) => request('GET', path, null, options),
  post: (path, body, options) => request('POST', path, body, options),
};
