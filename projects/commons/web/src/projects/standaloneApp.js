const HOSTS = new Set(['chefs.cozycommons.dev', 'smart-home.cozycommons.dev']);

// Cozy Apps that reuse this site's header. Their links to Commons pages must leave the app's own host.
export const onStandaloneApp = () => HOSTS.has(window.location.hostname);
