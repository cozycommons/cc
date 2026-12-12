import React, {useEffect, useRef, useState} from 'react';

// The API requires a Commons session. Keep it here, outside the game frame.
// Each side sends one description with its candidates once gathering finishes.
async function waitForSignal(request, room, role, kind, signal) {
  let since = 0;
  const deadline = Date.now() + 120000;
  while (!signal.aborted && Date.now() < deadline) {
    const {messages, next} = await request('coop/signal?room=' + encodeURIComponent(room) + '&for=' + role + '&since=' + since);
    signal.throwIfAborted();
    const match = messages.find(message => message.kind === kind);
    if (match) return {type: kind, sdp: match.payload.sdp};
    since = next;
    await new Promise(resolve => setTimeout(resolve, 1200));
  }
  throw new Error('Room timed out. Open a new room to try again.');
}

export function CoopHost({room, player, origin, request}) {
  const [status, setStatus] = useState('Preparing co-op…');
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    const {port1, port2} = new MessageChannel();
    port1.onmessage = async ({data}) => {
      if (data.type === 'connected') setStatus('Player 2 connected');
      if (data.type === 'closed') {
        setStatus('Co-op ended. Start a new game to host again.');
        controller.abort();
      }
      if (data.type !== 'offer') return;
      try {
        await request('coop/signal', 'POST', {room, from: 'host', kind: 'offer', payload: {sdp: data.sdp}});
        if (signal.aborted) return;
        setStatus('Waiting for Player 2…');
        port1.postMessage(await waitForSignal(request, room, 'host', 'answer', signal));
      } catch (error) {
        if (!signal.aborted) setStatus(error.message);
        port1.postMessage({type: 'stop'});
      }
    };
    // A StrictMode probe can unmount before the port reaches the frame.
    queueMicrotask(() => {
      if (!signal.aborted) player.current.contentWindow.postMessage({type: 'arcade-coop-host'}, origin, [port2]);
    });
    return () => {
      controller.abort();
      port1.postMessage({type: 'stop'});
      port1.close();
    };
  }, [room, player, origin, request]);
  return <p role="status">{status}</p>;
}

const PLAYER_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'KeyQ', 'KeyE']);

export function CoopGuest({room, request}) {
  const video = useRef(null);
  const [joining, setJoining] = useState(false);
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (!joining) return;
    const controller = new AbortController();
    const {signal} = controller;
    const stage = video.current;
    const peer = new RTCPeerConnection();
    function leave(message) {
      if (signal.aborted) return;
      setStatus(message);
      setJoining(false);
    }
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === 'failed' || peer.connectionState === 'disconnected') leave('Connection lost. Ask the host for a new room.');
    };
    peer.ontrack = ({streams}) => { stage.srcObject = streams[0]; };
    peer.ondatachannel = ({channel}) => {
      const held = new Set();
      const send = (code, down) => {
        if (channel.readyState === 'open') channel.send(JSON.stringify({code, down}));
      };
      channel.onopen = () => {
        stage.focus();
        setStatus('Connected as Player 2. Click the game to focus your controls.');
      };
      channel.onclose = () => leave('The host disconnected.');
      for (const type of ['keydown', 'keyup']) {
        stage.addEventListener(type, event => {
          if (!PLAYER_KEYS.has(event.code)) return;
          if (type === 'keydown' && (event.ctrlKey || event.metaKey || event.altKey)) return;
          event.preventDefault();
          if (event.repeat) return;
          const down = type === 'keydown';
          if (down) held.add(event.code);
          else held.delete(event.code);
          send(event.code, down);
        }, {signal});
      }
      stage.addEventListener('blur', () => {
        for (const code of held) send(code, false);
        held.clear();
      }, {signal});
    };
    peer.onicecandidate = async ({candidate}) => {
      if (candidate || signal.aborted) return;
      try {
        await request('coop/signal', 'POST', {room, from: 'guest', kind: 'answer', payload: {sdp: peer.localDescription.sdp}});
      } catch (error) { leave(error.message); }
    };
    async function connect() {
      const offer = await waitForSignal(request, room, 'guest', 'offer', signal);
      await peer.setRemoteDescription(offer);
      await peer.setLocalDescription(await peer.createAnswer());
    }
    connect().catch(error => leave(error.message));
    return () => {
      controller.abort();
      peer.close();
      stage.srcObject = null;
    };
  }, [joining, request, room]);
  return <section className="portal-panel portal-panel-body">
    <strong>Player 2 · Room {room}</strong>
    {!window.RTCPeerConnection && <p>This browser does not support WebRTC.</p>}
    {joining && <video ref={video} tabIndex={0} autoPlay muted playsInline aria-label="Player 2 game" />}
    {status && <p role="status">{status}</p>}
    <button className="portal-host" disabled={!window.RTCPeerConnection} onClick={() => {
      setStatus(joining ? '' : 'Connecting to the host…');
      setJoining(!joining);
    }}>{joining ? 'Leave room' : 'Join as Player 2'}</button>
  </section>;
}
