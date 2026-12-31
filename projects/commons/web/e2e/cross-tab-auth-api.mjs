// A made-up Supabase Auth and Cozy API for two accounts, which can hold an answer until the test releases it.
import {USER, reply} from './arcade-pages-api.mjs';

export const ANN = {...USER, shelf: 'Dino Eggs', cartridge: 'Homebrew Quest'};
export const BO = {...USER, id: '10000000-0000-4000-8000-000000000002', email: 'bo@example.test', user_metadata: {full_name: 'Bo Example'}, shelf: 'Pizza Oven', cartridge: 'Pocket Garden'};
const KIDS = [ANN.shelf, BO.shelf];
const HOUR = 3600;
// Supabase answers a refresh token used again this soon with the session it already gave out.
const REUSE_MS = 10_000;

export function authServer() {
  const owners = new Map();
  const refreshTokens = new Map();
  const justUsed = new Map();
  const held = new Set();
  const server = {signingIn: ANN, refreshes: [], handle, hold, releaseAll: () => {for (const gate of held) gate.release();}, ownerOf: header => owners.get(header?.replace(/^Bearer /, ''))};
  let issued = 0;

  function issue(user) {
    issued += 1;
    const expires_at = Math.floor(Date.now() / 1000) + HOUR;
    const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const access_token = `${part({alg: 'HS256', typ: 'JWT'})}.${part({sub: user.id, role: 'authenticated', exp: expires_at, session_id: `s-${issued}`})}.made-up`;
    const refresh_token = `refresh-${issued}`;
    owners.set(access_token, user);
    refreshTokens.set(refresh_token, user);
    return {access_token, refresh_token, token_type: 'bearer', expires_in: HOUR, expires_at};
  }

  // Requests that match wait for release(). `arrived` counts them.
  function hold(match) {
    const {promise, resolve} = Promise.withResolvers();
    const gate = {match, promise, arrived: 0, release() {held.delete(gate); resolve();}};
    held.add(gate);
    return gate;
  }

  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const path = url.pathname;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const send = (status, type, body, headers) => res.writeHead(status, {'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*, Authorization', 'Access-Control-Allow-Methods': '*', ...headers}).end(body);
    const json = (value, status = 200) => send(status, 'application/json', JSON.stringify(value));
    if (req.method === 'OPTIONS') return send(204, 'text/plain');
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    const user = server.ownerOf(req.headers.authorization);
    if (path === '/auth/v1/token') server.refreshes.push(body.refresh_token);
    for (const gate of held) if (gate.match(path, user)) {gate.arrived += 1; await gate.promise;}

    if (path === '/auth/v1/authorize') return send(302, 'text/plain', '', {Location: `${url.searchParams.get('redirect_to')}#${new URLSearchParams(issue(server.signingIn))}`});
    if (path === '/auth/v1/token') {
      const token = body.refresh_token;
      const owner = refreshTokens.get(token);
      if (owner) {
        refreshTokens.delete(token);
        justUsed.set(token, {at: performance.now(), session: {...issue(owner), user: owner}});
      }
      const used = justUsed.get(token);
      return used && performance.now() - used.at < REUSE_MS ? json(used.session) : json({code: 400, error_code: 'refresh_token_already_used', msg: 'Invalid Refresh Token: Already Used'}, 400);
    }
    if (path === '/auth/v1/logout') return send(204, 'text/plain');
    if (path.startsWith('/art/')) return send(200, 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"/>');
    if (path.startsWith('/arcade/w/')) return send(200, 'text/html', '<!doctype html><title>Made-up game</title>');
    if (path.startsWith('/arcade/guest/')) return json(reply(req.method, path.slice(8), url.searchParams, body, url.origin));
    if (!user) return json({detail: 'Sign in first.'}, 401);
    if (path === '/auth/v1/user') return json(user);
    if (path === '/account') return json({user_id: user.id, display_name: user.user_metadata.full_name, avatar_url: null, email: user.email});
    if (path === '/fridge/library') return json({items: []});
    const answer = path.startsWith('/arcade/') ? reply(req.method, path.slice(8), url.searchParams, body, url.origin) : null;
    if (path === '/arcade/package') return json({...answer, games: answer.games.filter(({title}) => title === user.shelf || !KIDS.includes(title))});
    if (path === '/arcade/vault') return json({...answer, games: answer.games.filter(({name}) => name === user.cartridge)});
    return json(answer || {});
  }

  return server;
}
