// Without select_account Google silently reuses the browser's last account.
export function startGoogleSignIn(client, redirectTo) {
  return client.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo, queryParams: { prompt: 'select_account' } },
  });
}
