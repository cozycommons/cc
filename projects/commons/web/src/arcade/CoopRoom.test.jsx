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

  it('activates Join as Player 2 and Turn sound on when pressing gamepad A without a mouse', async () => {
    const peers = stubGuestPeer();
    const request = vi.fn(async (_path, method) => {
      if (method === 'POST') return {ok: true, seq: 2};
      return {
        messages: [{from: 'host', kind: 'offer', payload: {sdp: 'host-offer', attempt: 'a1'}}],
        next: 1,
        ice_servers: STUN,
      };
    });

    const buttons = Array.from({length: 16}, () => ({pressed: false, value: 0}));
    const pad = {index: 0, connected: true, buttons, axes: [0, 0, 0, 0]};
    vi.stubGlobal('navigator', {...navigator, getGamepads: () => [pad]});
    const rafQueue = [];
    vi.stubGlobal('requestAnimationFrame', cb => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const flushFrame = () => {
      const queued = rafQueue.splice(0, rafQueue.length);
      for (const cb of queued) cb();
    };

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
      expect(screen.getByRole('button', {name: 'Join as Player 2'})).toBeInTheDocument();

      // Press gamepad A (button 0) while waiting to join.
      buttons[0].pressed = true;
      buttons[0].value = 1;
      await act(async () => {
        flushFrame();
      });

      await vi.waitFor(() => expect(peers).toHaveLength(1));
      expect(screen.getByRole('button', {name: 'Leave room'})).toBeInTheDocument();

      // Release A before sound becomes blocked.
      buttons[0].pressed = false;
      buttons[0].value = 0;

      const video = screen.getByLabelText('Player 2 game');
      await act(async () => {
        peers[0].ontrack({streams: [{id: 'remote-1'}]});
      });

      await screen.findByRole('button', {name: 'Turn sound on'});
      expect(video.muted).toBe(true);

      // Press gamepad A again to turn sound on.
      buttons[0].pressed = true;
      buttons[0].value = 1;
      await act(async () => {
        flushFrame();
      });

      await vi.waitFor(() => expect(screen.queryByRole('button', {name: 'Turn sound on'})).toBeNull());
      expect(video.muted).toBe(false);
    } finally {
      playSpy.mockRestore();
    }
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
  function hostRequest(path, method) {
    if (path.includes('&ice=1')) return {messages: [], next: 0};
    if (method === 'POST') return {seq: 1};
    return {messages: [{kind: 'answer', payload: {sdp: 'answer'}}], next: 2};
  }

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
    const request = vi.fn(hostRequest);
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
    const request = vi.fn(async (path, method) => {
      if (restarted) throw new Error('Unknown co-op room');
      return hostRequest(path, method);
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
      {messages: answered ? [{from: 'guest', kind: 'answer', payload: {sdp: 'late-answer'}}] : [], next: answered ? 2 : 1, ice_servers: STUN});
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
    const request = vi.fn(async (path, method) => {
      if (restarted) throw new Error('Unknown co-op room');
      return hostRequest(path, method);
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

function stubWebSockets() {
  const sockets = [];
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.sent = [];
      this.listeners = new Map();
      sockets.push(this);
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      this.listeners.set(type, list.filter(item => item !== fn));
    }
    emit(type, event = {}) {
      const handler = this['on' + type];
      if (typeof handler === 'function') handler(event);
      for (const fn of this.listeners.get(type) || []) fn(event);
    }
    open() {
      this.readyState = FakeWebSocket.OPEN;
      this.emit('open', {});
    }
    receive(payload) {
      this.emit('message', {data: typeof payload === 'string' ? payload : JSON.stringify(payload)});
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close(code = 1000, reason = '') {
      if (this.readyState === FakeWebSocket.CLOSED) return;
      this.readyState = FakeWebSocket.CLOSED;
      this.emit('close', {code, reason});
    }
  }
  vi.stubGlobal('WebSocket', FakeWebSocket);
  return sockets;
}

describe('Worker WebSocket signaling and TURN ICE provisioning', () => {
  const TURN_SERVERS = [{
    urls: ['stun:stun.cloudflare.com:3478', 'turns:turn.cloudflare.com:5349?transport=tcp'],
    username: 'u-turn',
    credential: 'c-turn',
  }];

  it('uses CoopRoomDO WebSocket for CoopHost without HTTP polling and passes TURN ice_servers to the frame', async () => {
    const sockets = stubWebSockets();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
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
    vi.stubGlobal('MessageChannel', class {
      constructor() {
        this.port1 = {onmessage: null, postMessage: vi.fn(), close: vi.fn()};
        this.port2 = {postMessage: msg => { this.port1.onmessage?.({data: msg}); }};
        channels.push(this);
      }
    });

    const request = vi.fn();
    render(<CoopHost
      room="do-room1"
      game="boxhead-2play"
      worker={{coopUrl: 'https://arcade-rooms.cozycommons.dev/v1/coop/rooms', ticket: 'rt1.host.sig', iceServers: TURN_SERVERS}}
      player={player}
      origin="https://play.example.test"
      request={request}
    />);

    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    expect(sockets[0].url).toBe('wss://arcade-rooms.cozycommons.dev/v1/coop/rooms/do-room1/ws?ticket=rt1.host.sig&role=host&since=0');

    await act(async () => {
      sockets[0].open();
      sockets[0].receive({t: 'hello', role: 'host', next: 0});
    });

    await vi.waitFor(() => expect(postedToFrame).toHaveLength(1));
    expect(postedToFrame[0].data).toEqual({type: 'arcade-coop-host', iceServers: TURN_SERVERS});
    expect(request).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Frame emits offer -> sent over WS immediately.
    await act(async () => {
      postedToFrame[0].port.postMessage({type: 'offer', sdp: 'host-ws-offer'});
      await Promise.resolve();
    });
    const offerFrame = sockets[0].sent.find(m => m.t === 'signal' && m.kind === 'offer');
    expect(offerFrame).toMatchObject({t: 'signal', kind: 'offer', payload: {sdp: 'host-ws-offer'}});

    await act(async () => {
      sockets[0].receive({t: 'ack', id: offerFrame.id, seq: 1});
      await Promise.resolve();
    });
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for Player 2…');

    // Guest answer + trickle ICE arrive immediately over WS.
    await act(async () => {
      sockets[0].receive({
        t: 'signal', seq: 2, from: 'guest', kind: 'answer',
        payload: {sdp: 'guest-ws-answer', attempt: offerFrame.payload.attempt},
      });
      sockets[0].receive({
        t: 'signal', seq: 3, from: 'guest', kind: 'ice',
        payload: {candidate: {candidate: 'guest-ws-ice'}, attempt: offerFrame.payload.attempt},
      });
    });
    await vi.waitFor(() => expect(channels[0].port1.postMessage).toHaveBeenCalledWith({type: 'answer', sdp: 'guest-ws-answer'}));
    expect(channels[0].port1.postMessage).toHaveBeenCalledWith({type: 'ice', candidate: {candidate: 'guest-ws-ice'}});
    await act(async () => {
      postedToFrame[0].port.postMessage({type: 'connected'});
      sockets[0].close(4408, 'idle');
    });
    expect(screen.getByRole('status')).toHaveTextContent('Player 2 connected');
    expect(screen.getByText(/Server restarted/i)).toBeInTheDocument();
    expect(channels[0].port1.close).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps playing when the Worker room expires after the data channel opens but before answer ack', async () => {
    const sockets = stubWebSockets();
    const peers = stubGuestPeer();
    const request = vi.fn();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const worker = {coopUrl: 'https://rooms.example.test', ticket: 'fixture'};
    render(<CoopGuest room="abc" worker={worker} request={request} />);
    fireEvent.click(screen.getByRole('button', {name: 'Join as Player 2'}));
    await act(async () => {
      sockets[0].open();
      sockets[0].receive({t: 'hello', next: 1});
      sockets[0].receive({t: 'signal', kind: 'offer', seq: 1, payload: {sdp: 'host'}});
    });
    expect(sockets[0].sent.at(-1)).toMatchObject({kind: 'answer'});
    const channel = {readyState: 'open'};
    await act(async () => {
      peers[0].ondatachannel({channel});
      channel.onopen();
      sockets[0].close(4408, 'idle');
    });
    expect(screen.getByRole('status')).toHaveTextContent('Connected as Player 2');
    expect(peers[0].close).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('uses ticket + WebSocket signaling for CoopGuest and falls back to Worker HTTP polling when WS drops', async () => {
    vi.useFakeTimers();
    const sockets = stubWebSockets();
    const peers = [];
    class TricklePeer {
      constructor(config) {
        this.config = config;
        this.close = vi.fn();
        this.addedIce = [];
        peers.push(this);
      }
      async setRemoteDescription(desc) { this.remoteDescription = desc; }
      async createAnswer() { return {type: 'answer', sdp: 'guest-ws-answer'}; }
      async setLocalDescription(answer) { this.localDescription = answer; }
      async addIceCandidate(c) { this.addedIce.push(c); }
    }
    vi.stubGlobal('RTCPeerConnection', TricklePeer);

    const workerHttpCalls = [];
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      workerHttpCalls.push({url, method: opts.method || 'GET', headers: opts.headers, body: opts.body ? JSON.parse(opts.body) : null});
      if (opts.method === 'POST') return {ok: true, status: 200, json: async () => ({ok: true, seq: 3})};
      const since = Number(new URL(url).searchParams.get('since') || 0);
      return {
        ok: true, status: 200,
        json: async () => ({
          messages: since < 2 ? [
            {from: 'host', kind: 'offer', payload: {sdp: 'host-http-fallback-offer', attempt: 'att-fb'}},
            {from: 'host', kind: 'ice', payload: {candidate: {candidate: 'host-fb-ice'}, attempt: 'att-fb'}},
          ] : [],
          next: 2,
        }),
      };
    }));

    const request = vi.fn(async (path, method, body) => {
      if (path === 'rooms/ticket' && method === 'POST') {
        expect(body).toEqual({game: 'boxhead-2play'});
        return {
          mode: 'worker',
          coop_url: 'https://arcade-rooms.cozycommons.dev/v1/coop/rooms',
          ticket: 'rt1.guest.sig',
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          ice_servers: TURN_SERVERS,
        };
      }
      throw new Error('Unexpected FastAPI request: ' + path);
    });

    render(<CoopGuest room="do-room1" game="boxhead-2play" request={request} />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', {name: 'Join as Player 2'}));
      await vi.advanceTimersByTimeAsync(0);
    });

    // WS fails immediately and exhausts bounded reconnects -> falls back to Worker HTTP polling!
    expect(sockets).toHaveLength(1);
    for (let i = 0; i < 3; i += 1) {
      const ws = sockets[sockets.length - 1];
      await act(async () => {
        ws.close(1006, 'network down');
        await vi.advanceTimersByTimeAsync(1000);
      });
    }
    expect(sockets.length).toBeLessThanOrEqual(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(peers).toHaveLength(1);
    expect(peers[0].config).toEqual({iceServers: TURN_SERVERS});
    expect(peers[0].addedIce).toEqual([{candidate: 'host-fb-ice'}]);
    expect(workerHttpCalls.some(c => c.method === 'GET' && c.url.includes('arcade-rooms.cozycommons.dev/v1/coop/rooms/do-room1/signal'))).toBe(true);
    expect(workerHttpCalls.some(c => c.method === 'POST' && c.body?.kind === 'answer' && c.headers?.Authorization === 'Bearer rt1.guest.sig')).toBe(true);

    // ICE failure with TURN configured reports relay diagnostic.
    peers[0].iceConnectionState = 'failed';
    await act(async () => { peers[0].oniceconnectionstatechange(); });
    expect(screen.getByRole('status')).toHaveTextContent(/TURN relay configured/i);
  });

  it('defaults to STUN when ice_servers is omitted and reports STUN-only on ICE failure', async () => {
    const peers = stubGuestPeer();
    const request = vi.fn(async (_path, method) => {
      if (method === 'POST') return {ok: true, seq: 2};
      return {
        messages: [{from: 'host', kind: 'offer', payload: {sdp: 'host-offer', attempt: 'a1'}}],
        next: 1,
      };
    });
    render(<CoopGuest room="zombies1" request={request} />);
    fireEvent.click(screen.getByRole('button', {name: 'Join as Player 2'}));
    await vi.waitFor(() => expect(peers).toHaveLength(1));
    expect(peers[0].config).toEqual({iceServers: STUN});
    peers[0].iceConnectionState = 'failed';
    await act(async () => { peers[0].oniceconnectionstatechange(); });
    expect(screen.getByRole('status')).toHaveTextContent(/STUN-only/i);
  });
});
