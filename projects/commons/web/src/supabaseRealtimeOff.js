// Replaces @supabase/realtime-js in the app bundle (see the alias in vite.config.js).
// No page subscribes to a channel. Remove the alias before using one.
export class RealtimeClient {
  setAuth() { return Promise.resolve(); }
  getChannels() { return []; }
  removeChannel() { return Promise.resolve('ok'); }
  removeAllChannels() { return Promise.resolve([]); }
  channel() { throw new Error('Supabase Realtime is left out of this build. Remove its alias in vite.config.js to use it.'); }
}
