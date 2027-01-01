// Preserve the exact encoding of unrelated fields, especially relay tickets.
export function parseProfileHash(hash = '') {
  const remaining = [];
  let token = '';
  let clean = false;
  for (const part of hash.replace(/^#/, '').split('&')) {
    if (!part.startsWith('profile=')) {
      remaining.push(part);
      continue;
    }
    clean = true;
    try {
      const value = decodeURIComponent(part.slice('profile='.length));
      if (!token && value.startsWith('wp.')) token = value;
    } catch { /* Strip malformed profile fields too. */ }
  }
  const rest = remaining.join('&');
  return { token, remainingHash: rest ? '#' + rest : '', clean };
}

export function captureProfileToken({ storage, location, history, hash = location.hash, storageKey }) {
  const { token } = parseProfileHash(hash);
  const { remainingHash, clean } = parseProfileHash(location.hash);
  if (clean) {
    try {
      history.replaceState(history.state ?? null, '', location.pathname + location.search + remainingHash);
    } catch { /* A sandbox may deny history changes. */ }
  }
  try {
    const store = typeof storage === 'function' ? storage() : storage;
    if (token) store.setItem(storageKey, token);
    return token || store.getItem(storageKey) || '';
  } catch {
    return token;
  }
}

// Display only. The server verifies the signature and scope before granting access.
export function decodeProfileTokenClaims(token) {
  try {
    const [prefix, header, payload, signature, extra] = token.split('.');
    if (prefix !== 'wp' || !header || !payload || !signature || extra !== undefined) return null;
    const bytes = base64ToBytes(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const claims = JSON.parse(new TextDecoder().decode(bytes));
    return claims && typeof claims === 'object' && !Array.isArray(claims) ? claims : null;
  } catch {
    return null;
  }
}

export function profileTokenName(token) {
  const claims = decodeProfileTokenClaims(token);
  return typeof claims?.name === 'string' ? claims.name : '';
}

export function formatBytes(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + ' GB';
  if (n >= 1e6) return Math.round(n / 1e6) + ' MB';
  if (n >= 1e3) return Math.round(n / 1e3) + ' KB';
  return (n || 0) + ' B';
}

export function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function base64ToBytes(str) {
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
