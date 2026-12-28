// Optional Commons account: a small menu control, plus match results for signed-in players.
// The game never waits for any of this and plays the same when the API is missing.
const TIMEOUT_MS = 8000;

export function matchReport(m) {
  const { winner, frame } = m.over;
  return { fighters: m.fighters.map(f => f.ch.id), winner: winner < 0 ? null : winner, cpu: m.fighters[1].cpu, stage: m.stage.id,
    seconds: Math.min(3600, Math.round(frame / 60)) };
}

export function createAccount(el, { fetch = globalThis.fetch.bind(globalThis), reload = () => location.reload() } = {}) {
  // 'unknown' until the API answers, so offline and local play show no control. 'in' always has a userId.
  let session = 'unknown', userId = null, inMenu = true, note = '', shown = '', loading = null;

  function render() {
    el.hidden = session === 'unknown' || !inMenu;
    const markup = session === 'in' ? `<span>${note || 'SAVING MATCH RESULTS'}</span><button type="button">SIGN OUT</button>`
      : session === 'out' ? '<a href="/_commons/login">SIGN IN TO SAVE MATCH RESULTS</a>' : '';
    if (markup !== shown) el.innerHTML = shown = markup;
  }

  async function check() {
    session = 'unknown'; userId = null;
    try {
      const response = await fetch('/api/starfall/health', { cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
      const health = response.ok ? await response.json() : null;
      if (health?.status === 'ok') { userId = health.user_id; session = userId ? 'in' : 'out'; }
    } catch { /* offline play needs no account */ }
    render();
  }
  const load = () => (loading ??= check().finally(() => { loading = null; }));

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
    load,
    showInMenu(value) { inMenu = value; render(); },
    async report(m) {
      const body = JSON.stringify(matchReport(m));
      if (session === 'unknown') await load();
      if (session !== 'in') return;
      let status = 0;
      try {
        const response = await fetch('/api/starfall/matches', { method: 'POST', body, keepalive: true, signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: { 'Content-Type': 'application/json', 'X-Starfall-Account': userId } });
        status = response.status;
      } catch { /* a lost result must not disturb the game */ }
      note = status === 201 ? '' : 'LAST MATCH NOT SAVED';
      // The session ended or another tab changed accounts. This match is not sent again for the new account.
      if (status === 401 || status === 409) await load();
      else render();
    },
  };
}
