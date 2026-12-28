// The optional Commons account. The feed never waits for it, and it stays hidden when the API is missing.
const TIMEOUT_MS = 8000;

export async function identity() {
  try {
    const response = await fetch('/api/loop/health', { cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
    const health = response.ok ? await response.json() : null;
    return health?.status === 'ok' ? health : null;
  } catch {
    return null;
  }
}

// Returns a function that shows whoever is signed in now.
export function mountAccount(root, onSignOut) {
  const [toggle, menu] = root.children;
  const [message, signIn, signOut] = menu.children;

  function open(shown) {
    menu.hidden = !shown;
    toggle.setAttribute('aria-expanded', shown);
  }
  toggle.onclick = () => open(menu.hidden);
  root.onkeydown = event => {
    if (event.key !== 'Escape' || menu.hidden) return;
    open(false);
    toggle.focus();
  };
  document.addEventListener('pointerdown', event => {
    if (!root.contains(event.target)) open(false);
  });
  signOut.onclick = async () => {
    signOut.disabled = true;
    try {
      const response = await fetch('/_commons/logout', { method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) throw Error('Sign-out failed');
      open(false);
      onSignOut();
    } catch {
      message.textContent = 'Couldn’t sign out. Try again.';
    } finally {
      signOut.disabled = false;
    }
  };

  return health => {
    root.hidden = !health;
    if (!health) return;
    const signedIn = Boolean(health.user_id);
    message.textContent = signedIn ? 'Signed in with Cozy Commons' : 'Sign in to keep your likes on every device';
    signIn.hidden = signedIn;
    signOut.hidden = !signedIn;
    toggle.dataset.signedIn = signedIn;
  };
}
