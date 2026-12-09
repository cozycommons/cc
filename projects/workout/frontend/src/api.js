import { getWorkoutAccount } from './workout/account';

async function request(method, path, body) {
 const headers = { 'Content-Type': 'application/json' };
 const account = getWorkoutAccount();
 if (account) headers['X-Workout-Account'] = account;
 const response = await fetch(path, { method, credentials: 'same-origin', headers, ...(body == null ? {} : { body: JSON.stringify(body) }) });
 if (!response.ok) { let error; try { error = await response.json(); } catch {} throw new Error(error?.detail ? JSON.stringify(error.detail) : response.statusText); }
 return response.status === 204 ? null : response.json();
}
export const api = { request, get: (path) => request('GET', path), post: (path, body) => request('POST', path, body) };
