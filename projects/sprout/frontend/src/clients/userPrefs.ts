import { defaultDisplayOpts, defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import type { UserPrefs, UserPrefsPatch } from "../../../src/contracts/words.ts";
import { api } from "../api";

const path = "/api/sprout/user-prefs";

function complete(prefs: Partial<UserPrefs>): UserPrefs {
  return { ...defaultUserPrefs, ...prefs, display_opts: { ...defaultDisplayOpts, ...prefs.display_opts } };
}

export const userPrefsApi = {
  get: () => api<Partial<UserPrefs>>(path).then(complete),
  update: (patch: UserPrefsPatch) =>
    api<Partial<UserPrefs>>(path, { method: "PATCH", body: JSON.stringify(patch) }).then(complete),
};
