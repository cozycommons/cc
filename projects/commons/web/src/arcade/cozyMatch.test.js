import { expect, it, vi } from 'vitest';
import { createMatches } from '../../../backend/arcade/game_web/cozy-match.mjs';

const tokenFor = (sub) => `wp.head.${btoa(JSON.stringify({ sub }))}.sig`;

function storage() {
  const items = new Map();
  return { items, getItem: (key) => items.get(key) ?? null, setItem: (key, value) => items.set(key, value) };
}

function server(...statuses) {
  return vi.fn(async (url, { body } = {}) => {
    const status = statuses.shift() || 200;
    return Response.json({ match: body && JSON.parse(body) }, { status });
  });
}

const open = (request, options = {}) => createMatches({ game: 'bo1', token: tokenFor('alice'), url: '/arcade/matches', storage: storage(), request, ...options });
const sent = (request) => request.mock.calls.map(([url, init]) => ({ url, ...init, body: JSON.parse(init.body) }));

it('saves one match under one id, and repeats keep its first end time', async () => {
  vi.useFakeTimers({ now: new Date('2026-12-23T18:00:00Z') });
  const request = server();
  const match = open(request).start({ mode: 'zclassic', map: 'zombie_theater', room: 'zm-abc123' });
  vi.setSystemTime(new Date('2026-12-23T18:05:00Z'));
  await match.update({ kills: 20, extras: { round: 3 } });
  vi.setSystemTime(new Date('2026-12-23T18:30:00Z'));
  await match.end({ kills: 90, extras: { points: 5000 } });
  vi.setSystemTime(new Date('2026-12-23T18:31:00Z'));
  const reply = await match.end({ kills: 91 });
  vi.useRealTimers();
  const calls = sent(request);
  expect(new Set(calls.map((call) => call.url))).toEqual(new Set([`/arcade/matches/${match.id}`]));
  expect(calls.map((call) => call.body.ended_at)).toEqual(['2026-12-23T18:05:00.000Z', '2026-12-23T18:30:00.000Z', '2026-12-23T18:30:00.000Z']);
  expect(calls[2]).toMatchObject({ method: 'PUT', keepalive: true, headers: { 'x-profile-token': tokenFor('alice') } });
  expect(reply.match).toEqual({
    game: 'bo1', mode: 'zclassic', map: 'zombie_theater', room: 'zm-abc123', started_at: '2026-12-23T18:00:00.000Z',
    ended_at: '2026-12-23T18:30:00.000Z', kills: 91, extras: { round: 3, points: 5000 },
  });
});

it('continues a match under its old id and start time', async () => {
  const request = server();
  const matches = open(request);
  const first = matches.start({ mode: 'war', map: 'mp_dome', room: 'mw-abcd' });
  await first.update({ kills: 10 });
  const { started_at } = sent(request)[0].body;
  const again = matches.start({ mode: 'war', map: 'mp_dome', room: 'mw-abcd', id: first.id, started_at });
  await again.end({ kills: 15 });
  const calls = sent(request);
  expect(again.id).toBe(first.id);
  expect(calls[1].url).toBe(calls[0].url);
  expect(calls[1].body).toMatchObject({ started_at, kills: 15 });
});

it('keeps a match that did not arrive and sends it on the next visit', async () => {
  const shared = storage();
  const down = vi.fn(async () => { throw new TypeError('offline'); });
  const lost = open(down, { storage: shared }).start({ mode: 'tdm', map: 'mp_nuked' });
  expect(await lost.end({ kills: 4 })).toBeNull();
  const restarting = open(server(503), { storage: shared });
  await restarting.flush();
  // Another account on this browser, or another game, never sends it.
  const other = server();
  await open(other, { storage: shared, token: tokenFor('bob') }).flush();
  await open(other, { storage: shared, game: 'mw2' }).flush();
  expect(other).not.toHaveBeenCalled();
  const back = server();
  await open(back, { storage: shared }).flush();
  expect(sent(back)).toHaveLength(1);
  expect(sent(back)[0]).toMatchObject({ url: `/arcade/matches/${lost.id}`, body: { kills: 4 } });
  await open(back, { storage: shared }).flush();
  expect(back).toHaveBeenCalledTimes(1);
});

it('drops a match the server refuses instead of sending it for ever', async () => {
  const shared = storage();
  const request = server(422);
  const matches = open(request, { storage: shared });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await matches.start({ mode: 'tdm', map: 'mp_nuked' }).end()).toEqual({ refused: 'status 422' });
  await matches.flush();
  expect(request).toHaveBeenCalledTimes(1);
});

it('survives a broken reply, and still sends the match after it', async () => {
  const request = vi.fn(async (_url, { body }) => (request.mock.calls.length === 1 ? new Response('<html>') : Response.json({ match: JSON.parse(body) })));
  const matches = open(request);
  const first = matches.start({ mode: 'tdm', map: 'mp_nuked' });
  expect(await first.update({ kills: 1 })).toBeNull();
  expect((await matches.start({ mode: 'tdm', map: 'mp_nuked' }).end({ kills: 2 })).match.kills).toBe(2);
  expect((await first.end({ kills: 3 })).match.kills).toBe(3);
});

it('sends the newest numbers when the browser has no room to store them', async () => {
  const full = storage();
  const request = server(503);
  const match = open(request, { storage: full }).start({ mode: 'tdm', map: 'mp_nuked' });
  await match.update({ kills: 1 });
  full.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };
  expect((await match.end({ kills: 30, result: 'won' })).match).toMatchObject({ kills: 30, result: 'won' });
  expect((await open(request, { storage: { ...full, getItem: () => null } }).start({ mode: 'tdm', map: 'mp_nuked' }).end({ kills: 9 })).match.kills).toBe(9);
});

it('does not hold a new match back while an old one gets no answer', async () => {
  const shared = storage();
  await open(server(503), { storage: shared }).start({ mode: 'tdm', map: 'mp_nuked' }).end({ kills: 1 });
  const request = vi.fn((_url, { body }) => (JSON.parse(body).kills === 1 ? new Promise(() => {}) : Promise.resolve(Response.json({ match: JSON.parse(body) }))));
  const matches = open(request, { storage: shared });
  matches.flush();
  expect((await matches.start({ mode: 'tdm', map: 'mp_nuked' }).end({ kills: 2 })).match.kills).toBe(2);
  expect(request.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
});

it('sends the newest numbers when saves overlap', async () => {
  let release;
  const request = vi.fn(() => new Promise((done) => { release = () => done(Response.json({})); }));
  const match = open(request).start({ mode: 'tdm', map: 'mp_nuked' });
  const first = match.update({ kills: 1 });
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  const second = match.end({ kills: 2 });
  release();
  await first;
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  release();
  await second;
  expect(sent(request).at(-1).body.kills).toBe(2);
});

it('answers every call when one request carried both saves', async () => {
  const request = server();
  const match = open(request).start({ mode: 'tdm', map: 'mp_nuked' });
  const replies = await Promise.all([match.update({ kills: 1 }), match.update({ kills: 2 }), match.end({ kills: 3 })]);
  expect(request).toHaveBeenCalledTimes(2);
  expect(replies.map((reply) => reply.match.kills)).toEqual([1, 3, 3]);
});

it('sends a result before the turn is over, as a closing page has no later one', async () => {
  const request = server();
  const match = open(request).start({ mode: 'tdm', map: 'mp_nuked' });
  await match.update({ kills: 1 });
  match.end({ kills: 2 });
  expect(sent(request).at(-1).body.kills).toBe(2);
});

it('saves nothing for a guest and works without storage', async () => {
  const request = server();
  const guest = open(request, { token: '' });
  expect(guest.signedIn).toBe(false);
  expect(await guest.start({ mode: 'tdm', map: 'mp_nuked' }).end({ kills: 1 })).toBeNull();
  expect(request).not.toHaveBeenCalled();
  expect(await open(request, { storage: null }).start({ mode: 'tdm', map: 'mp_nuked' }).end({ kills: 1 })).toBeTruthy();
});
