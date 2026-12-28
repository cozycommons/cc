import { getUrl } from '../api.js';
import { getClient } from '../supabase.js';

const chefs = 'https://chefs.cozycommons.dev';
const states = ['chefs.roast', 'chefs.roast.cook', 'chefs.roast.cooks', 'chefs.roast.oven',
  'sousvide.steak', 'sousvide.cook', 'sousvide.log', 'sousvide.cooks', 'sousvide.calibration'];
const equipment = new Set(['oven:still', 'oven:fan']);
const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

async function legacyRequest(message) {
  const client = getClient();
  const { data } = await client.auth.getSession();
  if (message.operation === 'storage') {
    const owner = data.session && !data.session.user.is_anonymous ? data.session.user.id : null;
    const matching = message.userId === owner;
    return Object.fromEntries(states.filter((key) => matching || !key.startsWith('chefs.roast.'))
      .map((key) => [key, localStorage.getItem(key)]));
  }
  if (!data.session || data.session.user.is_anonymous) {
    if (message.operation === 'profile') return null;
    throw new Error('Sign in to keep your cooks.');
  }
  if (message.operation !== 'profile' && message.userId !== data.session.user.id) {
    throw new Error('Your account changed. Reload Cozy Chefs.');
  }
  if (message.operation === 'logout') {
    const { error } = await client.auth.signOut();
    if (error) throw new Error('Could not sign out.');
    return null;
  }
  let path, method = 'GET', body;
  if (message.operation === 'profile') path = '/account';
  else if ((message.operation === 'list' || message.operation === 'forget') && equipment.has(message.equipment)) {
    path = `/chefs/cooks?equipment=${message.equipment}`;
    if (message.operation === 'forget') method = 'DELETE';
  } else if (message.operation === 'save' && typeof message.cook?.id === 'string' && idPattern.test(message.cook.id)) {
    path = `/chefs/cooks/${message.cook.id}`;
    method = 'PUT';
    body = JSON.stringify(message.cook);
    if (body.length > 100_000) throw new Error('Cook is too large.');
  } else throw new Error('Unsupported request.');
  const response = await fetch(`${getUrl()}${path}`, {
    method,
    ...(body ? { body } : {}),
    headers: { Authorization: `Bearer ${data.session.access_token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (message.operation === 'profile' && [401, 403].includes(response.status)) return null;
  if (!response.ok) throw new Error('Could not reach your saved cooks.');
  if (response.status === 204) return null;
  const result = await response.json();
  if (message.operation === 'profile') {
    const { user_id, display_name, avatar_url, email } = result;
    if (user_id !== data.session.user.id) return null;
    return { user_id, display_name, avatar_url, email };
  }
  return result;
}

export function startLegacyBridge() {
  if (window.parent === window) return;
  window.addEventListener('message', async (event) => {
    const message = event.data;
    if (event.origin !== chefs || event.source !== window.parent || message?.type !== 'chefs-request' || !Number.isSafeInteger(message.id)) return;
    try {
      const value = await legacyRequest(message);
      event.source.postMessage({ type: 'chefs-response', id: message.id, value }, chefs);
    } catch (error) {
      event.source.postMessage({ type: 'chefs-response', id: message.id, error: error.message }, chefs);
    }
  });
  window.parent.postMessage({ type: 'chefs-ready' }, chefs);
}
