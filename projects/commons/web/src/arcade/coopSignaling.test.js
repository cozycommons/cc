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
