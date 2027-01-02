// Keep build-time origins and the browser's credential-page boundary in one module.
export function credentialPage(pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return false; }
  return /^\/(account|oauth\/consent|fridge)(\/|$)/i.test(decoded);
}

export function fridgePage(pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return false; }
  return /^\/fridge(\/|$)/i.test(decoded);
}

// Which server document a path belongs to. Production Traefik sends /crowdset and
// /crowd-set to the separate Crowdset app (its own origin list, including R2), so
// the SPA must not client-route into them under this nginx document's policy.
export function documentKind(pathname) {
  if (fridgePage(pathname)) return 'fridge';
  if (credentialPage(pathname)) return 'credentials';
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return 'general'; }
  if (/^\/(__)?canvas(\/|$)/i.test(decoded)) return 'canvas';
  if (/^\/dice(\/|$)/i.test(decoded)) return 'dice';
  if (/^\/arcade(\/kids)?\/?$/i.test(decoded)) return 'arcade';
  return /^\/crowd-?set(\/|$)/i.test(decoded) ? 'crowdset' : 'general';
}

export function serviceUrl(value) {
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) || url.username || url.password
      || url.search || url.hash || /[\s;"'\\${}]/.test(value)) {
    throw new Error('CSP service URLs require HTTPS (HTTP only on loopback), without credentials, query or fragment');
  }
  return url.href.replace(/\/+$/, '');
}

export function contentSecurityPolicies(apiValue, supabaseValue, uploadValue = '', playerValue = '', fridgeContentValue = '', perfValue = '') {
  const api = serviceUrl(apiValue), supabase = serviceUrl(supabaseValue);
  // The Arcade player frame, on the API until a separate player origin is configured.
  const origins = [api, ...(playerValue ? [new URL(serviceUrl(playerValue)).origin] : [])];
  const frames = origins.map((o) => o + '/arcade/frame');
  // The hidden pages that fill a game's own file store from its lobby: Black Ops, Modern Warfare 2 and Battlefront.
  // Battlefront opens on the player origin when there is one, and its store is there.
  const generalFrames = [...frames, api + '/arcade/bo1/web/keep', api + '/arcade/mw2/web/preload', origins.at(-1) + '/arcade/openbf/web/preload'];
  const arcadeFrames = [...frames, ...origins.map((o) => o + '/arcade/w/')];
  const websocket = supabase.replace(/^http/, 'ws');
  const upload = uploadValue ? new URL(serviceUrl(uploadValue)).origin : '';
  const fridgeContent = (fridgeContentValue ? new URL(serviceUrl(fridgeContentValue)).origin : api) + '/fridge/c/';
  const perf = perfValue ? ' ' + serviceUrl(perfValue) : '';
  const common = "default-src 'self'; script-src 'self'; script-src-attr 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; frame-src 'none'; form-action 'none'; worker-src 'none'; manifest-src 'self'";
  const general = `${common.replace("frame-src 'none'", "frame-src " + generalFrames.join(' '))}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com/css2; font-src 'self' https://fonts.gstatic.com/s/ https://fonts.gstatic.com/l/font; connect-src 'self' ${new URL(api).origin} ${supabase}/auth/v1/ ${supabase}/rest/v1/ ${supabase}/storage/v1/ ${websocket}/realtime/v1/ https://gist.githubusercontent.com/homatthew/a417a860db31c1a9e5c13b08338b7a65/raw/ ${upload}${perf}; img-src 'self' https: data: blob:; media-src 'self' blob: ${upload}`;
  const credentials = `${common}; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src ${api}/account ${api}/account/ ${api}/cli/auth/challenge ${api}/cli/auth/approve ${api}/cli/auth/deny ${api}/cli/tokens ${api}/cli/tokens/ ${api}/fridge/nodes ${api}/fridge/nodes/ ${api}/fridge/enrollments/ ${api}/fridge/settings ${supabase}/auth/v1/ ${supabase}/storage/v1/; img-src 'self' data: blob: ${supabase}/storage/v1/ https://lh3.googleusercontent.com; media-src 'none'`;
  // The coach worker is served with its own policy. It alone may compile WebAssembly, and it can
  // reach nothing but this origin, where the engine's .wasm is.
  const coachWorker = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'";
  const canvasFrames = "'self' https://vital.cozycommons.dev https://ping.cozycommons.dev https://chefs.cozycommons.dev";
  const arcadeCoop = 'https://arcade-rooms.cozycommons.dev/v1/coop/ wss://arcade-rooms.cozycommons.dev/v1/coop/';
  return {
    general,
    coachWorker,
    arcade: general
      .replace("frame-src " + generalFrames.join(' '), "frame-src " + arcadeFrames.join(' '))
      .replace("worker-src 'none'", "worker-src 'self'")
      .replace(/connect-src ([^;]+)/, `connect-src $1 ${arcadeCoop}`),
    chefsCompat: `${common.replace("frame-ancestors 'none'", 'frame-ancestors https://chefs.cozycommons.dev')}; connect-src ${api}/chefs/cooks ${api}/chefs/cooks/ ${api}/account ${supabase}/auth/v1/`,
    canvas: general.replace("frame-src " + generalFrames.join(' '), "frame-src " + canvasFrames),
    workoutCanvas: `${common.replace("frame-ancestors 'none'", "frame-ancestors 'self'")}; connect-src 'none'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com/css2; font-src 'self' https://fonts.gstatic.com/s/; img-src 'self' data:`,
    dice: general.replace("frame-ancestors 'none'", "frame-ancestors 'self'"),
    credentials,
    fridge: `${common.replace("frame-src 'none'", `frame-src ${fridgeContent}`)}; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src ${api}/account ${api}/account/ ${api}/fridge/library ${api}/fridge/library/ ${api}/fridge/grants ${api}/fridge/grants/ ${api}/fridge/cache ${api}/fridge/cache/ ${api}/fridge/metrics ${supabase}/auth/v1/ ${supabase}/storage/v1/; img-src 'self' data: blob: ${supabase}/storage/v1/ https://lh3.googleusercontent.com ${fridgeContent}; media-src ${fridgeContent}`,
  };
}
