// Optional Commons account: a small menu control, plus match results for signed-in players.
// The game never waits for any of this and plays the same when the API is missing.
const TIMEOUT_MS = 8000;

export function matchReport(m) {
  const { winner, frame } = m.over;
  return { fighters: m.fighters.map(f => f.ch.id), winner: winner < 0 ? null : winner, cpu: m.fighters[1].cpu, stage: m.stage.id,
    seconds: Math.min(3600, Math.round(frame / 60)) };
}

export function createAccount(el, { fetch = globalThis.fetch.bind(globalThis), reload = () => location.reload() } = {}) {
  // 'unknown' until the API answers, so offline and local play show no control.
  let session = 'unknown', inMenu = true, note = '';

  function render() {
    el.hidden = session === 'unknown' || !inMenu;
    el.innerHTML = session === 'in' ? `<span>${note || 'SAVING MATCH RESULTS'}</span><button type="button">SIGN OUT</button>`
      : session === 'out' ? '<a href="/_commons/login">SIGN IN TO SAVE MATCH RESULTS</a>' : '';
  }

  async function signOut() {
    try {
      const response = await fetch('/_commons/logout', { method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) throw new Error('Sign-out failed');
      reload();
    } catch { note = 'COULD NOT SIGN OUT'; render(); }
  }

  el.addEventListener('click', e => { if (e.target.closest('button')) signOut(); });
  // The game cancels Enter and Space on the window, which would stop them from pressing a focused control.
  el.addEventListener('keydown', e => { if (e.code === 'Enter' || e.code === 'Space') e.stopPropagation(); });
  render();

  return {
    async load() {
      try {
        const response = await fetch('/api/starfall/health', { cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
        const health = response.ok ? await response.json() : null;
        if (health?.status === 'ok') session = health.user_id ? 'in' : 'out';
      } catch { /* offline play needs no account */ }
      render();
    },
    showInMenu(value) { inMenu = value; render(); },
    async report(m) {
      if (session !== 'in') return;
      try {
        const response = await fetch('/api/starfall/matches', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(matchReport(m)), keepalive: true, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (response.status === 401) { session = 'out'; render(); }
      } catch { /* a lost result must not disturb the game */ }
    },
  };
}
