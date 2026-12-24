const FAILED_SIGN_IN = ['error', 'error_code', 'error_description'];

// A cancelled sign-in leaves its error in the address. Returning there would fail the next sign-in too.
export function withoutSignInError(url) {
  for (const key of FAILED_SIGN_IN) if (url.searchParams.has(key)) url.searchParams.delete(key);
  return url;
}

// The page someone starts signing in from, which is where every sign-in returns.
export function returnHere() {
  const url = withoutSignInError(new URL(window.location.href));
  url.hash = '';
  return url.href;
}

// Without select_account Google silently reuses the browser's last account.
export function startGoogleSignIn(client, redirectTo) {
  return client.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo: redirectTo || returnHere(), queryParams: { prompt: 'select_account' } },
  });
}
