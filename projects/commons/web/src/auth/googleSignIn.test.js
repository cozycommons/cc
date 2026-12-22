import { expect, it, vi } from 'vitest';
import { startGoogleSignIn } from './googleSignIn.js';

it('always asks which Google account to use', async () => {
  const signInWithOAuth = vi.fn().mockResolvedValue({ data: {}, error: null });
  await startGoogleSignIn({ auth: { signInWithOAuth } }, 'https://example.test/arcade?game=mw2');
  expect(signInWithOAuth).toHaveBeenCalledWith({
    provider: 'google',
    options: { redirectTo: 'https://example.test/arcade?game=mw2', queryParams: { prompt: 'select_account' } },
  });
});
