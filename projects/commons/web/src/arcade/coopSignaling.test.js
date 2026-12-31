import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {createCoopSignaling} from './coopSignaling';
import {createRoomSignaling} from './CoopRoom';

const worker = {coopUrl: 'https://rooms.example.test/v1/coop/rooms', ticket: 'fixture'};
const since = url => Number(new URL(url).searchParams.get('since'));
let controller;

beforeEach(() => {
  vi.useFakeTimers();
  controller = new AbortController();
});

afterEach(() => {
  controller.abort();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function connect(role = 'guest') {
  return createRoomSignaling({worker, room: 'abc', role, signal: controller.signal});
}

function sockets() {
  const opened = [];
  vi.stubGlobal('WebSocket', class {
    sent = [];
    constructor(url) {
      this.since = since(url);
      opened.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    receive(frame) { this.onmessage({data: JSON.stringify(frame)}); }
    close(code = 1006) { this.onclose({code}); }
  });
  return opened;
}

it('replays the unread offer when disconnected after hello.next but before replay', async () => {
  const peers = sockets();
  const room = connect();
  peers[0].receive({t: 'hello', next: 2});
  peers[0].close();
  await vi.advanceTimersByTimeAsync(300);
  expect(peers[1].since).toBe(0);
  peers[1].receive({t: 'hello', next: 2});
  peers[1].receive({t: 'signal', seq: 1, kind: 'offer', payload: {sdp: 'unread'}});
  const {message} = await room.waitFor('offer', {timeoutMs: 15000});
  expect(message.payload.sdp).toBe('unread');
});

it('receives answer #2 after the Worker acknowledges host ICE #3 between polls', async () => {
  vi.stubGlobal('WebSocket', undefined);
  const polls = [];
  let highWater = 0;
  vi.stubGlobal('fetch', async (url, init) => {
    if (init.method === 'POST') return Response.json({seq: ++highWater});
    const cursor = since(url);
    polls.push(cursor);
    const messages = cursor < 2 && highWater >= 2 ? [{kind: 'answer', payload: {sdp: 'unread'}}] : [];
    return Response.json({messages, next: highWater});
  });
  const room = connect('host');
  await room.post('offer', {sdp: 'offer'});
  const waiting = room.waitFor('answer', {timeoutMs: 15000});
  await vi.advanceTimersByTimeAsync(0);
  highWater = 2;
  await room.post('ice', {candidate: 'host'});
  await vi.advanceTimersByTimeAsync(1200);
  const answer = await Promise.race([waiting, Promise.resolve(null)]);
  expect(polls).toEqual([0, 1]);
  expect(answer.message.payload.sdp).toBe('unread');
});

it('deduplicates socket replay, including ICE buffered before the current answer', async () => {
  const peers = sockets();
  const room = connect('host');
  const waiting = room.waitFor('answer', {attempt: 'current', timeoutMs: 15000});
  const ice = {t: 'signal', seq: 2, kind: 'ice', payload: {attempt: 'current', candidate: {candidate: 'first'}}};
  peers[0].receive({t: 'hello', next: 4});
  peers[0].receive({t: 'signal', seq: 1, kind: 'answer', payload: {attempt: 'old', sdp: 'stale'}});
  peers[0].receive(ice);
  peers[0].close();
  await vi.advanceTimersByTimeAsync(300);
  expect(peers[1].since).toBe(2);
  peers[1].receive({t: 'hello', next: 4});
  peers[1].receive(ice);
  peers[1].receive({t: 'signal', seq: 3, kind: 'ice', payload: {attempt: 'old', candidate: 'stale'}});
  peers[1].receive({t: 'signal', seq: 4, kind: 'answer', payload: {attempt: 'current', sdp: 'ok'}});
  expect((await waiting).message.payload.sdp).toBe('ok');
  const candidates = [];
  room.followIce('current', candidate => candidates.push(candidate), () => false);
  peers[1].receive(ice);
  peers[1].receive({t: 'signal', seq: 5, kind: 'ice', payload: {candidate: 'legacy'}});
  expect(candidates).toEqual([{candidate: 'first'}, {candidate: 'legacy'}]);
});

it('retries a disconnected ack in the same Worker room and resumes before the unread answer', async () => {
  const peers = sockets();
  const fetch = vi.fn(async () => Response.json({seq: 3}));
  vi.stubGlobal('fetch', fetch);
  const room = connect('host');
  peers[0].receive({t: 'hello', next: 0});
  const offer = room.post('offer', {sdp: 'offer', attempt: 'active'});
  peers[0].receive({t: 'ack', id: peers[0].sent[0].id, seq: 1});
  await offer;
  const ice = room.post('ice', {candidate: 'local'});
  await vi.advanceTimersByTimeAsync(0);
  expect(peers[0].sent.at(-1).kind).toBe('ice');
  peers[0].close();
  await ice;
  expect(fetch).toHaveBeenCalledOnce();
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe(worker.coopUrl + '/abc/signal');
  expect(JSON.parse(init.body)).toMatchObject({kind: 'ice', payload: {attempt: 'active', candidate: 'local'}});
  await vi.advanceTimersByTimeAsync(300);
  expect(peers[1].since).toBe(0);
  peers[1].receive({t: 'hello', next: 3});
  peers[1].receive({t: 'signal', seq: 2, kind: 'answer', payload: {sdp: 'legacy'}});
  const {message} = await room.waitFor('answer', {attempt: 'active', timeoutMs: 15000});
  expect(message.payload.sdp).toBe('legacy');
});

it('aborts pending ack fallback, queued ICE and reconnects on leave', async () => {
  const peers = sockets();
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const room = connect('host');
  peers[0].receive({t: 'hello', next: 0});
  const offer = room.post('offer', {sdp: 'offer'});
  const ice = room.post('ice', {candidate: 'early'});
  peers[0].close();
  controller.abort();
  await expect(offer).rejects.toBe(controller.signal.reason);
  await expect(ice).rejects.toBe(controller.signal.reason);
  await vi.advanceTimersByTimeAsync(15000);
  expect(fetch).not.toHaveBeenCalled();
  expect(peers).toHaveLength(1);
});

function httpRoom(poll, send) {
  return createCoopSignaling({
    clock: {now: Date.now, setTimeout, clearTimeout}, poll, send, signal: controller.signal,
  });
}

it('picks the latest offer and retains only its ICE across HTTP batches and SDP setup', async () => {
  const poll = vi.fn()
    .mockResolvedValueOnce({messages: [{kind: 'ice', payload: {attempt: 'new', candidate: 'early'}}], next: 1})
    .mockResolvedValueOnce({messages: [
      {kind: 'offer', payload: {attempt: 'old'}},
      {kind: 'ice', payload: {attempt: 'old', candidate: 'stale'}},
      {kind: 'offer', payload: {attempt: 'new'}},
    ], next: 4})
    .mockResolvedValueOnce({messages: [{kind: 'ice', payload: {attempt: 'new', candidate: 'late'}}], next: 5});
  const room = httpRoom(poll);
  const waiting = room.waitFor('offer', {timeoutMs: 15000});
  await vi.advanceTimersByTimeAsync(1200);
  const {message} = await waiting;
  expect(message.payload.attempt).toBe('new');
  const candidates = [];
  room.followIce(message.payload.attempt, c => candidates.push(c.candidate), () => false);
  expect(candidates).toEqual(['early']);
  await vi.advanceTimersByTimeAsync(400);
  expect(candidates).toEqual(['early', 'late']);
  room.close();
  await vi.advanceTimersByTimeAsync(400);
  expect(poll).toHaveBeenCalledTimes(3);
});

it.each(['offer', 'answer'])('holds outbound ICE until the %s is acknowledged', async kind => {
  const ack = Promise.withResolvers();
  const send = vi.fn(() => ack.promise);
  const room = httpRoom(null, send);
  const ice = room.post('ice', {candidate: 'local'});
  const sdp = room.post(kind, {attempt: 'active', sdp: 'v=0'});
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledExactlyOnceWith(kind, {attempt: 'active', sdp: 'v=0'});
  ack.resolve({seq: 1});
  await Promise.all([sdp, ice]);
  expect(send).toHaveBeenLastCalledWith('ice', {candidate: 'local', attempt: 'active'});
});

it('stops waiting at the invite deadline even if an HTTP poll is outstanding', async () => {
  const poll = vi.fn(() => new Promise(() => {}));
  const room = httpRoom(poll);
  const expired = expect(room.waitFor('answer', {timeoutMs: 14 * 60000})).rejects.toThrow('Room timed out');
  await vi.advanceTimersByTimeAsync(14 * 60000);
  await expired;
});

it('keeps using WebSocket across spaced drops when each reconnect receives hello', async () => {
  const peers = sockets();
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const room = connect('host');
  peers[0].receive({t: 'hello', next: 0});
  for (let i = 1; i <= 3; i++) {
    await vi.advanceTimersByTimeAsync(60000);
    peers.at(-1).close();
    await vi.advanceTimersByTimeAsync(900);
    expect(peers).toHaveLength(i + 1);
    peers.at(-1).receive({t: 'hello', next: 0});
  }
  const waiting = room.waitFor('answer', {timeoutMs: 15000});
  peers.at(-1).receive({t: 'signal', kind: 'answer', seq: 1, payload: {sdp: 'late'}});
  expect((await waiting).message.payload.sdp).toBe('late');
  expect(fetch).not.toHaveBeenCalled();
});

it('switches both directions to Worker HTTP when an open socket stops acknowledging ICE', async () => {
  const peers = sockets();
  const posts = [];
  const polls = [];
  vi.stubGlobal('fetch', async (url, init) => {
    if (init.method === 'POST') {
      posts.push(JSON.parse(init.body).payload.candidate);
      return Response.json({seq: 2 + posts.length});
    }
    polls.push(since(url));
    const messages = polls.length === 1
      ? [{kind: 'answer', payload: {sdp: 'recovered'}}]
      : [{kind: 'ice', payload: {candidate: 'remote'}}];
    return Response.json({messages, next: polls.length === 1 ? 3 : 5});
  });
  const room = connect('host');
  peers[0].receive({t: 'hello', next: 0});
  const offer = room.post('offer', {sdp: 'offer'});
  peers[0].receive({t: 'ack', id: peers[0].sent[0].id, seq: 1});
  await offer;
  const waiting = room.waitFor('answer', {timeoutMs: 15000});
  const first = room.post('ice', {candidate: 'first'});
  await vi.advanceTimersByTimeAsync(4999);
  expect(posts).toEqual([]);
  await vi.advanceTimersByTimeAsync(2);
  await first;
  const answer = await Promise.race([waiting, Promise.resolve(null)]);
  expect(polls).toEqual([0]);
  expect(answer.message.payload.sdp).toBe('recovered');
  const seen = [];
  room.followIce(null, candidate => seen.push(candidate.candidate), () => false);
  const second = room.post('ice', {candidate: 'second'});
  await vi.advanceTimersByTimeAsync(400);
  expect(posts).toEqual(['first', 'second']);
  await second;
  expect(polls).toEqual([0, 3]);
  expect(seen).toEqual(['remote']);
});

it('reuses the outstanding poll when a wait expires and starts again', async () => {
  const batch = Promise.withResolvers();
  const poll = vi.fn(() => batch.promise);
  const room = httpRoom(poll);
  const expired = expect(room.waitFor('offer', {timeoutMs: 15000})).rejects.toThrow('Room timed out');
  await vi.advanceTimersByTimeAsync(15000);
  await expired;
  const retry = room.waitFor('offer', {timeoutMs: 15000});
  batch.resolve({messages: [{kind: 'offer', payload: {sdp: 'received'}}], next: 1});
  expect((await retry).message.payload.sdp).toBe('received');
  expect(poll).toHaveBeenCalledOnce();
});

it('protects the active wait from a competing caller during host preparation', async () => {
  const batch = Promise.withResolvers();
  const poll = vi.fn(() => batch.promise);
  const room = httpRoom(poll);
  const preparing = room.prepareHost();
  const answer = room.waitFor('answer', {timeoutMs: 15000});
  await expect(room.waitFor('answer', {timeoutMs: 15000})).rejects.toThrow('Already waiting');
  batch.resolve({messages: [{kind: 'answer', payload: {sdp: 'original'}}], next: 1});
  await preparing;
  expect((await answer).message.payload.sdp).toBe('original');
  expect(poll).toHaveBeenCalledOnce();
});

it('cancels a scheduled poll when the next wait starts an immediate one', async () => {
  const batch = Promise.withResolvers();
  const poll = vi.fn(() => batch.promise).mockResolvedValueOnce({messages: [], next: 1});
  const room = httpRoom(poll);
  const expired = expect(room.waitFor('offer', {timeoutMs: 100})).rejects.toThrow('Room timed out');
  await vi.advanceTimersByTimeAsync(100);
  await expired;
  const retry = room.waitFor('offer', {timeoutMs: 15000});
  expect(poll).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1200);
  batch.resolve({messages: [{kind: 'offer', payload: {sdp: 'fresh'}}], next: 2});
  expect((await retry).message.payload.sdp).toBe('fresh');
  expect(poll).toHaveBeenCalledTimes(2);
});
