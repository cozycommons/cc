// Opened during the tap so the browser allows it. It says what is happening until its page is ready.
export function openWaitingTab(message = 'Opening…') {
  const tab = window.open('', '_blank');
  if (!tab) return null;
  tab.opener = null;
  try {
    const { document } = tab;
    document.title = message;
    document.body.textContent = message;
    document.body.style.cssText = 'margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f1e6;color:#3b322b;font:600 18px system-ui,sans-serif';
  } catch { /* The tab still opens its page. */ }
  return tab;
}
