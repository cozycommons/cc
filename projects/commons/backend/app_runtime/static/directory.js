const revision = document.currentScript.dataset.revision;
let checking = false;
let lastCheck = 0;
let editing = false;

document.addEventListener('input', () => { editing = true; });

async function refreshDirectory() {
  if (document.hidden || checking || Date.now() - lastCheck < 5000) return;
  checking = true;
  lastCheck = Date.now();
  try {
    const response = await fetch('/api/directory/revision', { cache: 'no-store' });
    if (response.status === 401) {
      location.reload();
      return;
    }
    if (!response.ok) return;
    const current = await response.json();
    if (current.revision !== revision && !editing && !document.querySelector('details[open]')) {
      location.reload();
    }
  } catch {
    // Keep the current view through transient network failures.
  } finally {
    checking = false;
  }
}

document.addEventListener('visibilitychange', refreshDirectory);
window.addEventListener('focus', refreshDirectory);
window.addEventListener('pageshow', event => { if (event.persisted) refreshDirectory(); });
setInterval(refreshDirectory, 90000);
