export type Run = {
  run_id: string; date: string; map: string; level: number | null; class: string | null; party: number | null;
  exp: number; seconds: number; exp_per_hour: number | null; mesos_per_hour: number | null; net_per_hour: number | null;
};
export type MapSummary = {
  map: string; runs: number; total_seconds: number; best_exp_per_hour: number | null; avg_exp_per_hour: number | null;
};
export type Token = { id: string; label: string; token_prefix: string; created_at: string; revoked_at: string | null };
export type NewToken = { id: string; label: string; token: string };
export type Training = { runs: Run[]; maps: MapSummary[]; tokens: Token[] };

const messages: Record<number, string> = {
  401: 'Your sign-in has ended. Reload the page to sign in again.',
  404: 'That token no longer exists. Reload the page.',
  409: 'You have the most tokens allowed, or your account changed. Reload the page.',
};

/** Every request names the account on screen, so another tab's sign-in cannot answer for it. */
async function ask<T>(user: string, path: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/maple/${path}`, {
      method, cache: 'no-store',
      headers: { 'X-Maple-Account': user, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new Error('Maple cannot be reached. Check your connection.');
  }
  if (!response.ok) throw new Error(messages[response.status] ?? 'The request failed. Try again.');
  return response.json();
}

export async function whoami(): Promise<string | null> {
  const response = await fetch('/api/maple/health', { cache: 'no-store' });
  if (!response.ok) throw new Error('Maple cannot be reached. Check your connection.');
  const { user }: { user: string | null } = await response.json();
  return user;
}

export async function loadTraining(user: string): Promise<Training> {
  const [{ runs }, { maps }, { tokens }] = await Promise.all([
    ask<Pick<Training, 'runs'>>(user, 'runs?limit=50'), ask<Pick<Training, 'maps'>>(user, 'summary'), ask<Pick<Training, 'tokens'>>(user, 'tokens'),
  ]);
  return { runs, maps, tokens };
}

export const createToken = (user: string, label: string) => ask<NewToken>(user, 'tokens', 'POST', { label });
export const replaceToken = (user: string, id: string) => ask<NewToken>(user, `tokens/${id}/rotate`, 'POST');
export const revokeToken = (user: string, id: string) => ask(user, `tokens/${id}/revoke`, 'POST');
export const deleteToken = (user: string, id: string) => ask(user, `tokens/${id}`, 'DELETE');

export async function signOut() {
  const response = await fetch('/_commons/logout', { method: 'POST' });
  if (!response.ok) throw new Error('Could not sign out. Try again.');
  window.location.assign('/');
}
