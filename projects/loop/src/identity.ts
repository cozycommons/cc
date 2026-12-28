import { createHmac } from 'node:crypto';
import { userId } from '@cozy/app/http';

const cookie = '__Host-loop-viewer';
const roles = ['member', 'contributor', 'owner'];

/** The signed-in user the edge vouches for: a user ID together with a signed-in role. */
export function verifiedUser(headers: Headers) {
  const id = userId(headers.get('X-Commons-App-User'));
  const role = headers.get('X-Commons-App-Role');
  return id && role && roles.includes(role) ? { id, role } : null;
}

export type Viewer = { key: string; account: string | null; setCookie?: string };

/**
 * Who a request's likes, notes and films belong to. A visitor is known by a random cookie that only their browser
 * holds. The prefixes keep a cookie that copies a user's ID from reaching that user's rows.
 */
export function viewerOf(headers: Headers): Viewer {
  const user = verifiedUser(headers);
  if (user) return { key: 'user:' + user.id, account: user.id };
  const pair = headers.get('Cookie')?.split(';').map((part) => part.trim()).find((part) => part.startsWith(cookie + '='));
  const known = userId(pair?.slice(cookie.length + 1) ?? null);
  if (known) return { key: 'anon:' + known, account: null };
  const id = crypto.randomUUID();
  return {
    key: 'anon:' + id,
    account: null,
    setCookie: `${cookie}=${id}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=31536000`,
  };
}

/** One home or office network. An IPv6 customer controls a whole /64, so only that part counts. */
export function networkOf(address: string) {
  if (!address.includes(':')) return address || 'unknown';
  const [head, tail] = address.toLowerCase().split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const groups = tail === undefined ? start : [...start, ...Array(Math.max(0, 8 - start.length - end.length)).fill('0'), ...end];
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':');
}

/** Rate limits need to tell networks apart, not to know them, so the address itself is never stored. */
export const networkKey = (headers: Headers, secret: string) =>
  createHmac('sha256', secret).update('loop:' + networkOf(headers.get('CF-Connecting-IP') ?? '')).digest('hex');
