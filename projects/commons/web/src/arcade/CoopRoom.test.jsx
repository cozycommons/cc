import React from 'react';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {CONNECT_TIMEOUT_MS, CoopGuest, CoopHost} from './CoopRoom';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const STUN = [{urls: ['stun:stun.cloudflare.com:3478']}];

function stubGuestPeer() {
  const peers = [];
  class FakePeerConnection {
    constructor(config) {
      this.config = config;
      this.close = vi.fn();
      this.remoteDescription = null;
      this.localDescription = null;
      peers.push(this);
    }
    async setRemoteDescription(desc) { this.remoteDescription = desc; }
    async createAnswer() { return {type: 'answer', sdp: 'guest-answer-' + peers.length}; }
    async setLocalDescription(answer) {
      this.localDescription = answer;
      this.onicecandidate?.({candidate: null});
    }
  }
  vi.stubGlobal('RTCPeerConnection', FakePeerConnection);
  return peers;
}

describe('CoopGuest', () => {
  it('passes server ICE servers to RTCPeerConnection, starts unmuted after Join, and toggles Mute with shared Toggle', async () => {
    const peers = stubGuestPeer();
    const request = vi.fn(async (path, method) => {
      if (method === 'POST') return {ok: true, seq: 2};
      return {
        messages: [{from: 'host', kind: 'offer', payload: {sdp: 'host-offer', attempt: 'a1'}}],
        next: 1,
        ice_servers: STUN,
      };
    });

    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    try {
      render(<CoopGuest room="zombies1" request={request} />);
      fireEvent.click(screen.getByRole('button', {name: 'Join as Player 2'}));

      await vi.waitFor(() => expect(peers).toHaveLength(1));
      expect(request).toHaveBeenCalledWith('coop/signal?room=zombies1&for=guest&since=0&ice=1');
      expect(peers[0].config).toEqual({iceServers: STUN});

      const video = screen.getByLabelText('Player 2 game');
      expect(video.muted).toBe(false);

      const stream = {id: 'remote-1'};
      await act(async () => {
        peers[0].ontrack({streams: [stream]});
      });
      expect(video.srcObject).toBe(stream);
      expect(playSpy).toHaveBeenCalled();
      expect(video.muted).toBe(false);
      expect(screen.queryByRole('button', {name: 'Turn sound on'})).toBeNull();

      const muteToggle = screen.getByRole('button', {name: 'Mute'});
      expect(muteToggle).toHaveAttribute('data-slot', 'toggle');
      expect(muteToggle).toHaveAttribute('aria-pressed', 'false');

      muteToggle.focus();
      fireEvent.click(muteToggle);
      expect(video).toHaveFocus();
      expect(muteToggle).toHaveAttribute('aria-pressed', 'true');
      expect(video.muted).toBe(true);

      await act(async () => {
        muteToggle.focus();
        fireEvent.click(muteToggle);
        await Promise.resolve();
      });
      expect(video).toHaveFocus();
      expect(muteToggle).toHaveAttribute('aria-pressed', 'false');
      expect(video.muted).toBe(false);
    } finally {
      playSpy.mockRestore();
    }
  });

  it('falls back to muted playback with one Turn sound on button when browser blocks autoplay audio', async () => {
    const peers = stubGuestPeer();
    const request = vi.fn(async (path, method) => {
      if (method === 'POST') return {ok: true, seq: 2};
      return {
        messages: [{from: 'host', kind: 'offer', payload: {sdp: 'host-offer', attempt: 'a1'}}],
        next: 1,
        ice_servers: STUN,
      };
    });

    let blockedOnce = true;
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function play() {
      if (blockedOnce && !this.muted) {
        blockedOnce = false;
        const err = new Error('Autoplay with sound blocked');
        err.name = 'NotAllowedError';
        return Promise.reject(err);
      }
      return Promise.resolve();
    });

    try {
      render(<CoopGuest room="zombies1" request={request} />);
      fireEvent.click(screen.getByRole('button', {name: 'Join as Player 2'}));
      await vi.waitFor(() => expect(peers).toHaveLength(1));

      const video = screen.getByLabelText('Player 2 game');
      await act(async () => {
        peers[0].ontrack({streams: [{id: 'remote-1'}]});
      });

      const unmuteBtn = await screen.findByRole('button', {name: 'Turn sound on'});
      expect(video.muted).toBe(true);
      expect(screen.queryByRole('button', {name: 'Mute'})).toBeNull();

      await act(async () => {
        unmuteBtn.focus();
        fireEvent.click(unmuteBtn);
      });
      expect(video).toHaveFocus();
      expect(video.muted).toBe(false);
      expect(screen.queryByRole('button', {name: 'Turn sound on'})).toBeNull();
      expect(screen.getByRole('button', {name: 'Mute'})).toHaveAttribute('aria-pressed', 'false');
    } finally {
      playSpy.mockRestore();
    }
  });

  it('times out after 15 seconds, closes the old peer, and connects cleanly on Try again', async () => {
    vi.useFakeTimers();
    const peers = stubGuestPeer();
    let offerCount = 0;
    const request = vi.fn(async (path, method) => {
      if (method === 'POST') return {ok: true, seq: offerCount * 2};
      offerCount += 1;
      return {
        messages: [{from: 'host', kind: 'offer', payload: {sdp: 'offer-' + offerCount, attempt: 'a' + offerCount}}],
        next: offerCount * 2 - 1,
        ice_servers: STUN,
      };
    });

    render(<CoopGuest room="zombies1" request={request} />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', {name: 'Join as Player 2'}));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(peers).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent('Connecting to the host…');

    await act(async () => {
      vi.advanceTimersByTime(CONNECT_TIMEOUT_MS);
    });
    expect(peers[0].close).toHaveBeenCalledOnce();
    expect(screen.getByRole('status')).toHaveTextContent(/15 seconds/i);
    const retryBtn = screen.getByRole('button', {name: 'Try again'});

    await act(async () => {
      fireEvent.click(retryBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(peers).toHaveLength(2);
    expect(peers[1].config).toEqual({iceServers: STUN});

    const channel = {readyState: 'open', send: vi.fn()};
    await act(async () => {
      peers[1].ondatachannel({channel});
      channel.onopen();
    });
    expect(screen.getByRole('status')).toHaveTextContent(/Connected as Player 2/i);

    const connection = state => act(async () => {
      peers[1].connectionState = state;
      peers[1].onconnectionstatechange();
    });
    const wait = ms => act(async () => { vi.advanceTimersByTime(ms); });

    // A short drop that comes back by itself changes nothing.
    await connection('disconnected');
    await wait(4000);
    await connection('connected');
    await wait(10000);
    expect(peers[1].close).not.toHaveBeenCalled();

    // A lasting drop shows a clear message and allows Try again.
    await connection('disconnected');
    await wait(5000);
    expect(peers[1].close).toHaveBeenCalledOnce();
    expect(screen.getByRole('status')).toHaveTextContent(/lost/i);
    expect(screen.getByRole('button', {name: 'Try again'})).toBeInTheDocument();
  });
});

describe('CoopGuest leaving early', () => {
  it('finds the same offer again unless it was answered', async () => {
    const peers = stubGuestPeer();
    const polls = [];
    let answer;
    const request = vi.fn((path, method) => {
      if (method === 'POST') return new Promise(resolve => { answer = resolve; });
      const since = Number(new URLSearchParams(path.split('?')[1]).get('since'));
      polls.push(since);
      const offers = [{from: 'host', kind: 'offer', payload: {sdp: 'host-offer', attempt: 'a1'}}];
      return Promise.resolve({messages: offers.slice(since), next: 1, ice_servers: STUN});
    });
    render(<CoopGuest room="zombies1" request={request} />);
    const click = name => act(async () => { fireEvent.click(screen.getByRole('button', {name})); });

    await click('Join as Player 2');
    await vi.waitFor(() => expect(peers).toHaveLength(1));
    await click('Leave room');
    await click('Join as Player 2');
    await vi.waitFor(() => expect(peers).toHaveLength(2));
    expect(polls).toEqual([0, 0]);

    await act(async () => { answer({ok: true, seq: 2}); });
    await click('Leave room');
    await click('Join as Player 2');
    await vi.waitFor(() => expect(polls).toEqual([0, 0, 1]));
    expect(peers).toHaveLength(2);
  });
});

describe('CoopHost', () => {
  it('keeps a connected room alive through the idle limit and stops on unmount', async () => {
    vi.useFakeTimers();
    let send;
    vi.stubGlobal('MessageChannel', class {
      constructor() {
        this.port1 = {postMessage: vi.fn(), close: vi.fn()};
        this.port2 = data => this.port1.onmessage({data});
      }
    });
    const player = {current: {contentWindow: {postMessage: (_data, _origin, [port]) => { send = port; }}}};
    const request = vi.fn(async (_path, method) => method === 'POST' ? {seq: 1} :
      {messages: [{kind: 'answer', payload: {sdp: 'answer'}}], next: 2});
    const {unmount} = render(<CoopHost room="room" player={player} origin="https://play.example.test" request={request} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await send({type: 'offer', sdp: 'offer'}); await send({type: 'connected'}); });
    request.mockClear();
    request.mockRejectedValueOnce(new TypeError('offline'));
    await act(async () => { await vi.advanceTimersByTimeAsync(16 * 60000); });
    expect(request).toHaveBeenCalledTimes(16);
    expect(request).toHaveBeenLastCalledWith('coop/signal?room=room&for=host&since=2');
    expect(screen.getByRole('status')).toHaveTextContent('Player 2 connected');
    unmount();
    await vi.advanceTimersByTimeAsync(60000);
    expect(request).toHaveBeenCalledTimes(16);
  });

  it('keeps a live connection when the server forgets the room, and gives the room up once Player 2 drops', async () => {
    vi.useFakeTimers();
    const channels = [];
    vi.stubGlobal('MessageChannel', class {
      constructor() {
        this.port1 = {postMessage: vi.fn(), close: vi.fn()};
        this.port2 = data => this.port1.onmessage({data});
        channels.push(this);
      }
    });
    const player = {current: {contentWindow: {postMessage: vi.fn()}}};
    let restarted = false;
    const request = vi.fn(async (_path, method) => {
      if (restarted) throw new Error('Unknown co-op room');
      return method === 'POST' ? {seq: 1} : {messages: [{kind: 'answer', payload: {sdp: 'answer'}}], next: 2};
    });
    const onRoomGone = vi.fn();
    render(<CoopHost room="room" player={player} origin="https://play.example.test" request={request} onRoomGone={onRoomGone} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const [{port1, port2: send}] = channels;
    await act(async () => { await send({type: 'offer', sdp: 'offer'}); await send({type: 'connected'}); });

    restarted = true;
    request.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60000); });
    expect(port1.postMessage).not.toHaveBeenCalledWith({type: 'stop'});
    expect(port1.close).not.toHaveBeenCalled();
    expect(onRoomGone).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Player 2 connected');
    expect(request).toHaveBeenCalledOnce();

    // Reconnecting needs the server's room, so only now is it gone.
    await act(async () => { await send({type: 'closed'}); await vi.advanceTimersByTimeAsync(0); });
    expect(port1.close).toHaveBeenCalledOnce();
    expect(onRoomGone).toHaveBeenCalledExactlyOnceWith('room');
  });

  it('waits minutes for a friend to open the link', async () => {
    vi.useFakeTimers();
    let port;
    const player = {current: {contentWindow: {postMessage: (_data, _origin, [sent]) => { port = sent; }}}};
    vi.stubGlobal('MessageChannel', class {
      constructor() {
        this.port1 = {postMessage: vi.fn(), close: vi.fn()};
        this.port2 = {offer: () => this.port1.onmessage({data: {type: 'offer', sdp: 'host-offer'}})};
      }
    });
    let answered = false;
    const request = vi.fn(async (path, method) => method === 'POST' ? {ok: true, seq: 1} :
      {messages: answered ? [{from: 'guest', kind: 'answer', payload: {sdp: 'late-answer'}}] : [], next: 1, ice_servers: STUN});
    render(<CoopHost room="zombies1" player={player} origin="https://play.example.test" request={request} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { port.offer(); await vi.advanceTimersByTimeAsync(10 * 60000); });
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for Player 2…');
    expect(request.mock.calls.length).toBeLessThan(260);

    answered = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.getByRole('status')).toHaveTextContent('Connecting to Player 2…');
  });

  it('fetches ICE servers for the frame, times out after 15 seconds, and offers the seat again by itself', async () => {
    vi.useFakeTimers();
    const postedToFrame = [];
    const player = {
      current: {
        contentWindow: {
          postMessage: vi.fn((data, origin, transfer) => {
            postedToFrame.push({data, origin, port: transfer[0]});
          }),
        },
      },
    };
    const channels = [];
    class FakePort {
      constructor() {
        this.onmessage = null;
        this.sent = [];
        this.closed = false;
      }
      postMessage(msg) { this.sent.push(msg); }
      close() { this.closed = true; }
    }
    vi.stubGlobal('MessageChannel', class {
      constructor() {
        this.port1 = new FakePort();
        this.port2 = new FakePort();
        this.port1.peer = this.port2;
        this.port2.peer = this.port1;
        this.port2.postMessage = msg => { this.port1.onmessage?.({data: msg}); };
        channels.push(this);
      }
    });

    let round = 0;
    const request = vi.fn(async (path, method) => {
      if (path.includes('&ice=1')) {
        round += 1;
        return {messages: [], next: (round - 1) * 2, ice_servers: STUN};
      }
      if (method === 'POST') return {ok: true, seq: round * 2 - 1};
      return {
        messages: [{from: 'guest', kind: 'answer', payload: {sdp: 'guest-answer-' + round}}],
        next: round * 2,
      };
    });

    render(<CoopHost room="zombies1" player={player} origin="https://play.example.test" request={request} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(postedToFrame).toHaveLength(1);
    expect(postedToFrame[0].data).toEqual({type: 'arcade-coop-host', iceServers: STUN});

    // Frame posts offer -> host posts offer, receives answer, sends answer to frame.
    await act(async () => {
      postedToFrame[0].port.postMessage({type: 'offer', sdp: 'host-offer-1'});
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('status')).toHaveTextContent('Connecting to Player 2…');
    expect(channels[0].port1.sent).toContainEqual({type: 'answer', sdp: 'guest-answer-1'});

    // No connected event within 15s -> closes old port and offers Try again.
    await act(async () => {
      vi.advanceTimersByTime(CONNECT_TIMEOUT_MS);
    });
    expect(channels[0].port1.sent).toContainEqual({type: 'stop'});
    expect(channels[0].port1.closed).toBe(true);
    // Player 2 did answer, so the host's page asks for a new offer without a click.
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    expect(screen.getByRole('status')).toHaveTextContent('Could not connect to Player 2 within 15 seconds. Preparing co-op…');
    expect(postedToFrame).toHaveLength(2);
    expect(postedToFrame[1].data).toEqual({type: 'arcade-coop-host', iceServers: STUN});

    await act(async () => {
      postedToFrame[1].port.postMessage({type: 'offer', sdp: 'host-offer-2'});
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    await act(async () => {
      postedToFrame[1].port.postMessage({type: 'connected'});
    });
    expect(screen.getByRole('status')).toHaveTextContent('Player 2 connected');

    // A drop during the game also reopens the seat. A frame that then fails before anyone joins needs a click.
    await act(async () => {
      postedToFrame[1].port.postMessage({type: 'closed'});
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    expect(postedToFrame).toHaveLength(3);
    expect(screen.getByRole('status')).toHaveTextContent('Connection to Player 2 was lost. Preparing co-op…');
    await act(async () => { postedToFrame[2].port.postMessage({type: 'closed'}); });
    await act(async () => { fireEvent.click(screen.getByRole('button', {name: 'Try again'})); });
    expect(postedToFrame).toHaveLength(4);
  });

  it('shows a non-blocking restart hint when the server forgets a live room and clears it on disconnect', async () => {
    vi.useFakeTimers();
    const channels = [];
    vi.stubGlobal('MessageChannel', class {
      constructor() {
        this.port1 = {postMessage: vi.fn(), close: vi.fn()};
        this.port2 = data => this.port1.onmessage({data});
        channels.push(this);
      }
    });
    const player = {current: {contentWindow: {postMessage: vi.fn()}}};
    let restarted = false;
    const request = vi.fn(async (_path, method) => {
      if (restarted) throw new Error('Unknown co-op room');
      return method === 'POST' ? {seq: 1} : {messages: [{kind: 'answer', payload: {sdp: 'answer'}}], next: 2};
    });
    const onRoomGone = vi.fn();
    render(<CoopHost room="room" player={player} origin="https://play.example.test" request={request} onRoomGone={onRoomGone} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const [{port2: send}] = channels;
    await act(async () => { await send({type: 'offer', sdp: 'offer'}); await send({type: 'connected'}); });

    restarted = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(screen.getByRole('status')).toHaveTextContent('Player 2 connected');
    expect(screen.getByText(/Server restarted/i)).toHaveTextContent(/New invite link/i);
    expect(onRoomGone).not.toHaveBeenCalled();

    await act(async () => { await send({type: 'closed'}); await vi.advanceTimersByTimeAsync(0); });
    expect(onRoomGone).toHaveBeenCalledExactlyOnceWith('room');
  });

  it('trickles ICE candidates for host and guest immediately without 5s gather stall and surfaces NAT/ICE failure', async () => {
    vi.useFakeTimers();
    const peers = [];
    class TricklePeer {
      constructor(config) {
        this.config = config;
        this.close = vi.fn();
        this.addedIce = [];
        peers.push(this);
      }
      async setRemoteDescription(desc) { this.remoteDescription = desc; }
      async createAnswer() { return {type: 'answer', sdp: 'guest-trickle-answer'}; }
      // Never fires null candidate synchronously — verifies we do NOT stall for 5s!
      async setLocalDescription(answer) { this.localDescription = answer; }
      async addIceCandidate(c) { this.addedIce.push(c); }
    }
    vi.stubGlobal('RTCPeerConnection', TricklePeer);

    const posted = [];
    const request = vi.fn(async (path, method, body) => {
      if (method === 'POST') {
        posted.push(body);
        return {ok: true, seq: posted.length + 2};
      }
      return {
        messages: [
          {from: 'host', kind: 'offer', payload: {sdp: 'host-trickle-offer', attempt: 'att1'}},
          {from: 'host', kind: 'ice', payload: {candidate: {candidate: 'host-cand-1', sdpMid: '0'}, attempt: 'att1'}},
        ],
        next: 2,
        ice_servers: STUN,
      };
    });

    render(<CoopGuest room="zombies1" request={request} />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', {name: 'Join as Player 2'}));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(peers).toHaveLength(1);
    // Answer posted immediately at t=0ms (no 5000ms ICE gather stall).
    expect(posted.some(p => p.kind === 'answer' && p.payload.sdp === 'guest-trickle-answer')).toBe(true);
    // Host ICE candidate delivered alongside offer was applied.
    expect(peers[0].addedIce).toEqual([{candidate: 'host-cand-1', sdpMid: '0'}]);

    // Guest trickles a local ICE candidate.
    await act(async () => {
      peers[0].onicecandidate({candidate: {toJSON: () => ({candidate: 'guest-cand-1', sdpMid: '0'})}});
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(posted.some(p => p.kind === 'ice' && p.payload.candidate.candidate === 'guest-cand-1')).toBe(true);

    // Guest input sends full state + monotonic seq.
    const sentFrames = [];
    const channel = {readyState: 'open', send: vi.fn(msg => sentFrames.push(JSON.parse(msg)))};
    await act(async () => {
      peers[0].ondatachannel({channel});
      channel.onopen();
    });
    const video = screen.getByLabelText('Player 2 game');
    fireEvent.keyDown(video, {code: 'KeyW'});
    fireEvent.keyUp(video, {code: 'KeyW'});
    expect(sentFrames[0]).toMatchObject({code: 'KeyW', down: true, held: ['KeyW'], seq: 1});
    expect(sentFrames[1]).toMatchObject({code: 'KeyW', down: false, held: [], seq: 2});

    // NAT/ICE failure surfaces an actionable diagnostic.
    peers[0].iceConnectionState = 'failed';
    await act(async () => {
      peers[0].oniceconnectionstatechange();
    });
    expect(screen.getByRole('status')).toHaveTextContent(/lost|NAT|ICE/i);
  });
});
