// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

// Pages follow the session through followSession, useCozyAuth, useArcadeSession, perArcadeAccount,
// useCommonsIdentity or useTripsAuth. Those handle the first session, a late answer and unsubscribing,
// and tell a page about sign-ins, switches and sign-outs in other tabs. A file that listens to
// supabase-js itself must handle all of that, so each one is listed here with its reason.
const LISTENS_ITSELF = {
  'src/auth/sessionSync.js': 'defines followSession and the cross-tab sync',
  'src/supabase.js': 'passes the shared client through',
  'src/contexts/SupabaseContext.jsx': 'passes the shared client through',
  'src/components/commonsIdentity.js': 'the store behind useCommonsIdentity, outside React',
  'src/dice/useDiceAuth.js': 'checks a restored sandbox session before using it',
  'src/admin/Admin.jsx': 'asks the server for access again on every account change',
  'src/crowdset/Crowdset.jsx': 'swaps the session for a Crowdset cookie',
  'src/analytics/RouteAnalytics.jsx': 'counts account changes and loads the client only when needed',
  'src/fantasy/auth.js': 'loads the client only when a session may exist, to keep Anonymous Fantasy small',
  'src/fantasy/Fantasy.jsx': 'uses that small client and rejects late admin checks',
};
// A second client would miss the sync and race the first one to refresh the token.
const CREATES_CLIENT = ['src/supabase.js'];

const withoutComments = (source) => source.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, '');
const sources = readdirSync('src', { recursive: true })
  .map((file) => path.posix.join('src', file.split(path.sep).join('/')))
  .filter((file) => /\.[jt]sx?$/.test(file) && !/\.(?:test|spec)\.[jt]sx?$/.test(file))
  .map((file) => ({ file, code: withoutComments(readFileSync(file, 'utf8')) }));
const filesWith = (pattern) => sources.filter(({ code }) => pattern.test(code)).map(({ file }) => file).sort();

it('only the listed files listen to supabase-js auth events themselves', () => {
  expect(filesWith(/\bonAuthStateChange\b/), 'Use followSession or a session hook instead.').toEqual(Object.keys(LISTENS_ITSELF).sort());
});

it('only supabase.js creates a Supabase client', () => {
  expect(filesWith(/\bcreateClient\b|\bGoTrueClient\b/)).toEqual(CREATES_CLIENT);
});
