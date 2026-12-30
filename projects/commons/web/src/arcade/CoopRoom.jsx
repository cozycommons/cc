import React, {useEffect, useRef, useState} from 'react';
import {Button} from '@/components/ui/button';
import {Toggle} from '@/components/ui/toggle';

export const CONNECT_TIMEOUT_MS = 15000;
// The host's page keeps its room alive by polling, so a friend has time to find and open the link.
const GUEST_WAIT_TIMEOUT_MS = 14 * 60000;
const POLL_INTERVAL_MS = 1200;
const SLOW_POLL_AFTER_MS = 60000;
const SLOW_POLL_INTERVAL_MS = 3000;
const HEARTBEAT_MS = 60000;
// A home connection can drop out for a moment and come back by itself.
const RECOVER_MS = 5000;
const ICE_GATHER_TIMEOUT_MS = 5000;

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

// The API requires a Commons session. Keep it here, outside the game frame.
// Each side sends one description with its candidates once gathering finishes.
async function waitForSignal(request, room, role, kind, {
  since = 0,
  attempt = null,
  includeIce = false,
  timeoutMs,
  timeoutMessage = 'Room timed out. Try again.',
  signal,
}) {
  let cursor = since;
  let iceServers = null;
  let askedIce = false;
  const started = Date.now();
  const deadline = started + timeoutMs;
  while (!signal.aborted && Date.now() < deadline) {
    const iceQuery = includeIce && !askedIce ? '&ice=1' : '';
    askedIce = true;
    const response = await request(
      'coop/signal?room=' + encodeURIComponent(room) + '&for=' + role + '&since=' + cursor + iceQuery
    );
    signal.throwIfAborted();
    if (Array.isArray(response.ice_servers)) iceServers = response.ice_servers;
    const messages = Array.isArray(response.messages) ? response.messages : [];
    const matching = messages.filter(message => message.kind === kind &&
      (!attempt || !message.payload?.attempt || message.payload.attempt === attempt));
    const match = matching[matching.length - 1];
    if (typeof response.next === 'number') cursor = response.next;
    if (match) return {message: match, next: cursor, iceServers: iceServers || []};
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const interval = Date.now() - started < SLOW_POLL_AFTER_MS ? POLL_INTERVAL_MS : SLOW_POLL_INTERVAL_MS;
    await sleep(Math.min(interval, remaining), signal);
  }
  signal.throwIfAborted();
  throw new Error(timeoutMessage);
}

export function CoopHost({room, player, origin, request, onRoomGone}) {
  const [status, setStatus] = useState('Preparing co-op…');
  const [canRetry, setCanRetry] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const sinceRef = useRef(0);
  const noteRef = useRef('');

  useEffect(() => { sinceRef.current = 0; }, [room]);

  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    let port1 = null;
    let prepareTimer = null;
    let connectTimer = null;
    let heartbeatTimer = null;
    let connected = false;
    let answered = false;

    const cleanupPort = () => {
      if (!port1) return;
      const p = port1;
      port1 = null;
      p.postMessage({type: 'stop'});
      p.close();
    };

    const fail = message => {
      if (signal.aborted) return;
      clearTimeout(prepareTimer);
      clearTimeout(connectTimer);
      clearTimeout(heartbeatTimer);
      controller.abort();
      cleanupPort();
      if (message === 'Unknown co-op room' && onRoomGone) {
        onRoomGone(room);
        return;
      }
      if (answered) {
        // Someone did join. The host is busy playing, so offer the seat again without a click.
        noteRef.current = message + ' ';
        setRetryCount(c => c + 1);
        return;
      }
      noteRef.current = '';
      setStatus(message);
      setCanRetry(true);
    };

    async function heartbeat() {
      try {
        await request('coop/signal?room=' + encodeURIComponent(room) + '&for=host&since=' + sinceRef.current);
      } catch (error) {
        // The peer connection works without the server. A lost room, such as after an API restart, ends only
        // the polling: if Player 2 drops later, the reconnect finds the room gone and gives it up.
        if (error?.message === 'Unknown co-op room') return;
      }
      if (!signal.aborted) heartbeatTimer = setTimeout(heartbeat, HEARTBEAT_MS);
    }

    async function start() {
      setCanRetry(false);
      setStatus(noteRef.current + 'Preparing co-op…');
      const init = await request(
        'coop/signal?room=' + encodeURIComponent(room) + '&for=host&since=' + sinceRef.current + '&ice=1'
      );
      if (signal.aborted) return;
      if (typeof init?.next === 'number') sinceRef.current = init.next;
      const iceServers = Array.isArray(init?.ice_servers) ? init.ice_servers : [];
      const channel = new MessageChannel();
      port1 = channel.port1;
      prepareTimer = setTimeout(() => {
        fail('Could not prepare the co-op stream within 15 seconds. Try again.');
      }, CONNECT_TIMEOUT_MS);

      port1.onmessage = async ({data}) => {
        if (signal.aborted) return;
        if (data.type === 'connected') {
          if (connected) return;
          connected = true;
          heartbeatTimer = setTimeout(heartbeat, HEARTBEAT_MS);
          noteRef.current = '';
          clearTimeout(connectTimer);
          connectTimer = null;
          setStatus('Player 2 connected');
          setCanRetry(false);
          return;
        }
        if (data.type === 'closed') {
          fail(connected
            ? 'Connection to Player 2 was lost.'
            : 'Could not connect to Player 2. Your networks may be blocking a direct connection.');
          return;
        }
        if (data.type !== 'offer') return;
        clearTimeout(prepareTimer);
        prepareTimer = null;
        try {
          const attempt = globalThis.crypto?.randomUUID?.() || (Date.now() + '-' + Math.random().toString(36).slice(2, 8));
          const posted = await request('coop/signal', 'POST', {
            room, from: 'host', kind: 'offer', payload: {sdp: data.sdp, attempt},
          });
          if (signal.aborted) return;
          const afterOffer = typeof posted?.seq === 'number' ? posted.seq : sinceRef.current;
          sinceRef.current = afterOffer;
          setStatus(noteRef.current + 'Waiting for Player 2…');
          const {message: answer, next} = await waitForSignal(request, room, 'host', 'answer', {
            since: afterOffer,
            attempt,
            timeoutMs: GUEST_WAIT_TIMEOUT_MS,
            timeoutMessage: 'Player 2 did not join in time. Try again.',
            signal,
          });
          sinceRef.current = next;
          if (signal.aborted) return;
          answered = true;
          setStatus('Connecting to Player 2…');
          connectTimer = setTimeout(() => {
            fail('Could not connect to Player 2 within 15 seconds.');
          }, CONNECT_TIMEOUT_MS);
          port1?.postMessage({type: 'answer', sdp: answer.payload.sdp});
        } catch (error) {
          fail(error?.message || 'Could not connect to Player 2. Try again.');
        }
      };

      // A StrictMode probe can unmount before the port reaches the frame.
      queueMicrotask(() => {
        if (!signal.aborted && player.current?.contentWindow) {
          player.current.contentWindow.postMessage({type: 'arcade-coop-host', iceServers}, origin, [channel.port2]);
        }
      });
    }

    start().catch(error => fail(error?.message || 'Could not start co-op. Try again.'));

    return () => {
      clearTimeout(prepareTimer);
      clearTimeout(connectTimer);
      clearTimeout(heartbeatTimer);
      controller.abort();
      cleanupPort();
    };
  }, [room, player, origin, request, retryCount, onRoomGone]);

  return <div className="arcade-coop-host">
    <p role="status">{status}</p>
    {canRetry && (
      <Button type="button" variant="outline" size="sm" onClick={() => setRetryCount(c => c + 1)}>
        Try again
      </Button>
    )}
  </div>;
}

const GUEST_KEY_MAP = {
  KeyW: 'KeyW', KeyA: 'KeyA', KeyS: 'KeyS', KeyD: 'KeyD', Space: 'Space', KeyQ: 'KeyQ', KeyE: 'KeyE',
  ArrowUp: 'KeyW', ArrowLeft: 'KeyA', ArrowDown: 'KeyS', ArrowRight: 'KeyD', Slash: 'Space', Comma: 'KeyQ', Period: 'KeyE',
};
const GUEST_PAD_MAP = [
  [12, 'KeyW'], [13, 'KeyS'], [14, 'KeyA'], [15, 'KeyD'],
  [0, 'Space'], [2, 'Space'], [7, 'Space'], [4, 'KeyQ'], [5, 'KeyE'],
];

export function CoopGuest({room, request}) {
  const video = useRef(null);
  const [joining, setJoining] = useState(false);
  const [attemptId, setAttemptId] = useState(0);
  const [status, setStatus] = useState('');
  const [failed, setFailed] = useState(false);
  const [muted, setMuted] = useState(false);
  const [soundBlocked, setSoundBlocked] = useState(false);
  const mutedRef = useRef(false);
  const sinceRef = useRef(0);

  useEffect(() => { sinceRef.current = 0; }, [room]);

  useEffect(() => {
    mutedRef.current = muted;
    if (video.current && !soundBlocked) video.current.muted = muted;
  }, [muted, soundBlocked]);

  useEffect(() => {
    if (!joining) return;
    const controller = new AbortController();
    const {signal} = controller;
    const stage = video.current;
    let peer = null;
    let padRaf = null;
    let gatherTimer = null;
    let recoverTimer = null;
    let connected = false;
    let gotOffer = false;
    let fallbackStream = null;

    const fail = message => {
      if (signal.aborted) return;
      clearTimeout(connectTimer);
      clearTimeout(gatherTimer);
      clearTimeout(recoverTimer);
      controller.abort();
      if (padRaf !== null) {
        cancelAnimationFrame(padRaf);
        padRaf = null;
      }
      peer?.close();
      peer = null;
      if (stage) stage.srcObject = null;
      setSoundBlocked(false);
      setStatus(message);
      setFailed(true);
      setJoining(false);
    };

    let connectTimer = null;
    const startTimer = () => {
      clearTimeout(connectTimer);
      connectTimer = setTimeout(() => {
        fail(gotOffer
          ? 'Could not connect to the host within 15 seconds. Your networks may be blocking a direct connection.'
          : 'Could not reach the host within 15 seconds. Check that the host is ready and try again.');
      }, CONNECT_TIMEOUT_MS);
    };
    startTimer();

    const startPlayback = async () => {
      if (!stage || signal.aborted) return;
      stage.muted = mutedRef.current;
      if (typeof stage.play !== 'function') return;
      try {
        await stage.play();
        if (!signal.aborted && !mutedRef.current) setSoundBlocked(false);
      } catch (err) {
        if (signal.aborted) return;
        if (!mutedRef.current && err?.name === 'NotAllowedError') {
          stage.muted = true;
          setSoundBlocked(true);
          Promise.resolve(stage.play()).catch(() => {});
        }
      }
    };

    async function connect() {
      const {message: offer, next, iceServers} = await waitForSignal(request, room, 'guest', 'offer', {
        since: sinceRef.current,
        includeIce: true,
        timeoutMs: CONNECT_TIMEOUT_MS,
        timeoutMessage: 'Could not reach the host within 15 seconds. Check that the host is ready and try again.',
        signal,
      });
      gotOffer = true;
      if (signal.aborted) return;
      peer = new RTCPeerConnection(iceServers.length ? {iceServers} : undefined);
      const lost = () => fail(connected
        ? 'Connection to the host was lost. Try again to reconnect.'
        : 'Could not connect to the host. Your networks may be blocking a direct connection.');
      const checkConnection = () => {
        clearTimeout(recoverTimer);
        if (!peer) return;
        if (peer.connectionState === 'failed' || peer.connectionState === 'closed' ||
            peer.iceConnectionState === 'failed') lost();
        else if (peer.connectionState === 'disconnected') recoverTimer = setTimeout(lost, RECOVER_MS);
      };
      peer.onconnectionstatechange = checkConnection;
      peer.oniceconnectionstatechange = checkConnection;
      peer.ontrack = ({track, streams}) => {
        if (signal.aborted || !stage) return;
        const incoming = streams?.[0];
        if (incoming) {
          if (stage.srcObject !== incoming) stage.srcObject = incoming;
        } else if (track && typeof MediaStream === 'function') {
          if (!fallbackStream) fallbackStream = new MediaStream();
          fallbackStream.addTrack(track);
          if (stage.srcObject !== fallbackStream) stage.srcObject = fallbackStream;
        }
        void startPlayback();
      };
      peer.ondatachannel = ({channel}) => {
        const held = new Map(); // mapped code -> Set of sources
        const send = (code, down) => {
          if (channel.readyState === 'open') channel.send(JSON.stringify({code, down}));
        };
        const setSource = (code, source, down) => {
          const sources = held.get(code);
          if (down) {
            if (sources) { sources.add(source); return; }
            held.set(code, new Set([source]));
            send(code, true);
          } else if (sources?.delete(source) && !sources.size) {
            held.delete(code);
            send(code, false);
          }
        };
        const releaseAll = () => {
          for (const code of held.keys()) send(code, false);
          held.clear();
        };
        channel.onopen = () => {
          connected = true;
          clearTimeout(connectTimer);
          stage?.focus();
          setStatus('Connected as Player 2. Use WASD, Arrows, or a Gamepad.');
        };
        channel.onclose = () => fail('The host disconnected. Try again when the host is ready.');
        for (const type of ['keydown', 'keyup']) {
          stage?.addEventListener(type, event => {
            const mapped = GUEST_KEY_MAP[event.code];
            if (!mapped) return;
            if (type === 'keydown' && (event.ctrlKey || event.metaKey || event.altKey)) return;
            event.preventDefault();
            if (event.repeat) return;
            setSource(mapped, 'key:' + event.code, type === 'keydown');
          }, {signal});
        }
        stage?.addEventListener('blur', releaseAll, {signal});
        if (navigator.getGamepads) {
          const padHeld = new Set();
          const stick = (pad, axis, sign) => sign * (pad.axes[axis] || 0) > 0.5;
          const pressed = pad => btn => pad.buttons[btn]?.pressed ||
            (btn === 12 && stick(pad, 1, -1)) || (btn === 13 && stick(pad, 1, 1)) ||
            (btn === 14 && stick(pad, 0, -1)) || (btn === 15 && stick(pad, 0, 1));
          const poll = () => {
            if (signal.aborted) return;
            const pads = [...navigator.getGamepads()].filter(p => p?.connected);
            const now = new Set();
            if (pads[0]) {
              const isDown = pressed(pads[0]);
              for (const [btn, code] of GUEST_PAD_MAP) if (isDown(btn)) now.add(code);
            }
            for (const code of now) if (!padHeld.has(code)) { padHeld.add(code); setSource(code, 'pad', true); }
            for (const code of padHeld) if (!now.has(code)) { padHeld.delete(code); setSource(code, 'pad', false); }
            padRaf = pads.length ? requestAnimationFrame(poll) : null;
          };
          window.addEventListener('gamepadconnected', () => {
            if (padRaf === null) padRaf = requestAnimationFrame(poll);
          }, {signal});
          poll();
        }
      };

      let answerSent = false;
      const sendAnswer = async () => {
        if (answerSent || signal.aborted || !peer?.localDescription?.sdp) return;
        answerSent = true;
        clearTimeout(gatherTimer);
        try {
          await request('coop/signal', 'POST', {
            room, from: 'guest', kind: 'answer',
            payload: {
              sdp: peer.localDescription.sdp,
              ...(offer.payload?.attempt ? {attempt: offer.payload.attempt} : {}),
            },
          });
          // Only an answered offer is used up. Leaving earlier must find the same offer on the next Join.
          sinceRef.current = next;
          // Finding the route took part of the 15 seconds. The host's side starts counting only now.
          if (!signal.aborted && !connected) startTimer();
        } catch (error) { fail(error?.message || 'Could not send reply to the host. Try again.'); }
      };
      peer.onicecandidate = ({candidate}) => {
        if (!candidate) void sendAnswer();
      };
      await peer.setRemoteDescription({type: 'offer', sdp: offer.payload.sdp});
      if (signal.aborted) return;
      await peer.setLocalDescription(await peer.createAnswer());
      if (!answerSent && !signal.aborted) gatherTimer = setTimeout(() => void sendAnswer(), ICE_GATHER_TIMEOUT_MS);
    }

    connect().catch(error => fail(error?.message || 'Could not connect to the host. Try again.'));
    return () => {
      clearTimeout(connectTimer);
      clearTimeout(gatherTimer);
      clearTimeout(recoverTimer);
      controller.abort();
      if (padRaf !== null) cancelAnimationFrame(padRaf);
      peer?.close();
      if (stage) stage.srcObject = null;
    };
  }, [joining, attemptId, request, room]);

  function enableSound() {
    setMuted(false);
    mutedRef.current = false;
    const stage = video.current;
    if (!stage) { setSoundBlocked(false); return; }
    stage.muted = false;
    if (typeof stage.play === 'function') {
      Promise.resolve(stage.play())
        .then(() => setSoundBlocked(false))
        .catch(() => {});
    } else {
      setSoundBlocked(false);
    }
    stage.focus();
  }

  function handleMuteChange(nextMuted) {
    setMuted(nextMuted);
    mutedRef.current = nextMuted;
    if (nextMuted) setSoundBlocked(false);
    const stage = video.current;
    if (!stage) return;
    stage.muted = nextMuted;
    if (!nextMuted && typeof stage.play === 'function') {
      Promise.resolve(stage.play())
        .then(() => setSoundBlocked(false))
        .catch(err => {
          if (err?.name === 'NotAllowedError') {
            stage.muted = true;
            setSoundBlocked(true);
          }
        });
    }
    stage.focus();
  }

  return <section className="portal-panel portal-panel-body">
    <strong>Player 2 · Room {room}</strong>
    {!joining && <p className="arcade-note">You connect directly to the host, so your networks can see each other&apos;s internet address.</p>}
    {!window.RTCPeerConnection && <p>This browser does not support WebRTC.</p>}
    {joining && <video ref={video} tabIndex={0} autoPlay muted={muted || soundBlocked} playsInline aria-label="Player 2 game" />}
    {status && <p role="status">{status}</p>}
    <div className="arcade-coop-controls">
      <Button type="button" className="portal-host" disabled={!window.RTCPeerConnection} onClick={() => {
        if (joining) {
          setJoining(false);
          setFailed(false);
          setSoundBlocked(false);
          setStatus('');
        } else {
          setFailed(false);
          setSoundBlocked(false);
          setStatus('Connecting to the host…');
          setJoining(true);
          setAttemptId(id => id + 1);
        }
      }}>{joining ? 'Leave room' : failed ? 'Try again' : 'Join as Player 2'}</Button>
      {joining && soundBlocked && (
        <Button type="button" variant="secondary" onClick={enableSound}>Turn sound on</Button>
      )}
      {joining && !soundBlocked && (
        <Toggle type="button" variant="outline" pressed={muted} onPressedChange={handleMuteChange}>
          Mute
        </Toggle>
      )}
    </div>
  </section>;
}
