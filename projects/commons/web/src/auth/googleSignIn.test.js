import { afterEach, expect, it, vi } from 'vitest';
import { returnHere, startGoogleSignIn } from './googleSignIn.js';

afterEach(() => window.history.replaceState({}, '', '/'));

it('always asks which Google account to use', async () => {
  const signInWithOAuth = vi.fn().mockResolvedValue({ data: {}, error: null });
  await startGoogleSignIn({ auth: { signInWithOAuth } }, 'https://example.test/arcade?game=mw2');
  expect(signInWithOAuth).toHaveBeenCalledWith({
    provider: 'google',
    options: { redirectTo: 'https://example.test/arcade?game=mw2', queryParams: { prompt: 'select_account' } },
  });
});

it('returns to the page sign-in started from, keeping its query', async () => {
  window.history.replaceState({}, '', '/dice/stats?view=duos#top');
  const signInWithOAuth = vi.fn().mockResolvedValue({ data: {}, error: null });
  await startGoogleSignIn({ auth: { signInWithOAuth } });
  expect(signInWithOAuth.mock.calls[0][0].options.redirectTo).toBe(`${window.location.origin}/dice/stats?view=duos`);
});

it('drops the error a cancelled sign-in left behind, so the next one works', () => {
  window.history.replaceState({}, '', '/trips/t1?error=access_denied&error_code=x&error_description=cancelled&tab=history#error=access_denied');
  expect(returnHere()).toBe(`${window.location.origin}/trips/t1?tab=history`);
});
