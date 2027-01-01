// Black Ops Multiplayer and Modern Warfare 3 keep the player's rank in their own save.
export const SAVED_RANKS = {
  bo1: async request => {
    const [{matchReport, rankOf, readProgress}, saved] = await Promise.all([import('../../../backend/arcade/bo1_web/progress.mjs'), request('web-profiles/bo1')]);
    const bytes = readProgress(saved.files || {});
    if (!bytes) return null;
    const {kills, deaths} = matchReport(new Uint8Array(bytes.length), bytes);
    return {...rankOf(bytes), kills, deaths};
  },
  mw2: async request => {
    const [{progressFor, readProfile}, saved] = await Promise.all([import('./mw3Progress.js'), request('web-profiles/mw2')]);
    const profile = readProfile(saved.files || {});
    return profile && progressFor(profile);
  },
};
