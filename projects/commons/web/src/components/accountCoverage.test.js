// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

// Every page shows the shared account control, so people can always see who is
// signed in, switch and sign out. A new page gets it from <SiteHeader>, or from
// <AccountMenu> inside its own header. Arcade pages use <ArcadeAccount> or <LobbyBar>.
const NO_ACCOUNT_CONTROL = {
  '/arcade/kids': 'account links stay in the parent panel',
  '/arcade/s/:code': 'share link that forwards to a game',
  '/arcade/lobbies': 'redirect',
  '/arcade/cousin-game': 'redirect',
  '/oauth/consent': 'approval prompt for one application',
  '/design/dice': 'design system sample',
  '/canvas': 'central screen canvas',
  '/__canvas': 'dev/canvas screen preview host',
  '/vital': 'redirect',
  '/chefs/*': 'redirect in production; the local self-host keeps ChefsRoutes',
  '/chefs-sign-in': 'redirect',
  '/sousvide': 'redirect',
  '/crowd-set': 'redirect',
  '*': 'redirect',
};
const CONTROL = /<(?:SiteHeader|AccountMenu|ArcadeAccount|LobbyBar)\b/;
const DEFINITIONS = ['SiteHeader.jsx', 'AccountMenu.jsx', 'ArcadeSignIn.jsx', 'LobbyBar.jsx'];

const src = path.resolve('src');
const app = readFileSync(path.join(src, 'App.jsx'), 'utf8');

function resolve(from, specifier) {
  const base = path.resolve(path.dirname(from), specifier);
  return [base, `${base}.jsx`, `${base}.js`].find((file) => /\.jsx?$/.test(file) && existsSync(file));
}

function showsControl(file, seen = new Set()) {
  if (!file || seen.has(file)) return false;
  seen.add(file);
  const source = readFileSync(file, 'utf8');
  if (!DEFINITIONS.includes(path.basename(file)) && CONTROL.test(source)) return true;
  return [...source.matchAll(/(?:from\s+|import\()['"](\.[^'"]+)['"]/g)]
    .some(([, specifier]) => showsControl(resolve(file, specifier), seen));
}

function pageFile(component) {
  const lazy = app.match(new RegExp(`const ${component} = (?:lazyWithRecovery|React\\.lazy)\\((?:\\(\\) => import\\('([^']+)'\\)|(\\w+))`));
  const specifier = lazy?.[1] || app.match(new RegExp(`const ${lazy?.[2]} = [^;]*?import\\('([^']+)'\\)`))?.[1];
  return specifier?.startsWith('.') ? resolve(path.join(src, 'App.jsx'), specifier) : undefined;
}

const routes = [...app.matchAll(/<Route\s+path="([^"]+)"\s+element=\{([\s\S]*?)\}\s*\/>\s*(?=<Route|<\/Routes>)/g)]
  .map(([, route, element]) => {
    const components = [...element.matchAll(/<([A-Z]\w*)\b(?!\.)/g)].map(([, name]) => name);
    return { route, file: components.map(pageFile).find(Boolean) };
  });

it('reads every route', () => {
  expect(routes).toHaveLength(app.match(/<Route\b/g).length);
});

it.each(routes)('$route has the shared account control', ({ route, file }) => {
  expect(showsControl(file)).toBe(!(route in NO_ACCOUNT_CONTROL));
});
