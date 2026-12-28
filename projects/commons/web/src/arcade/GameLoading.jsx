import React, {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {resolveThumb} from './gameLinks.js';
import {readEvidence} from '../perf/forensics.js';
import WaitingRoomGame from './WaitingRoomGame.jsx';
import '../../../backend/arcade/game_web/cozy-load.css';

const OPEN_LIMIT_MS = 20000;
const SILENT_LIMIT_MS = 8000;
const FROZEN_LIMIT_MS = 45000;
const SLOW_MS = 9000;
const PLAY_WAIT_MS = 3500;
const PLAY_AT_ONCE = new Set(['pokemon-gen1']);
const FIRST_STEP = 0.04;
const PLAIN = {
  from: '#8FD3F0', to: '#D9F1F4', accent: '#EFA63A', ink: '#3B322B', ring: '#FFFDF7', on: '#2B211B',
  says: ['Getting the game', 'Setting it up', 'Nearly there'],
};
const COLOURS = ['from', 'to', 'accent', 'ink', 'ring', 'on'];
const WAITING = {stage: 'opening', at: 0, label: '', more: '', again: false};
const ORBS = [
  {x: '10%', s: '26px', d: '10s', o: '-2s'},
  {x: '24%', s: '16px', d: '8s', o: '-5s'},
  {x: '42%', s: '30px', d: '12s', o: '-1s'},
  {x: '64%', s: '18px', d: '9s', o: '-6s'},
  {x: '80%', s: '28px', d: '11s', o: '-3s'},
  {x: '91%', s: '14px', d: '7.5s', o: '-4s'},
];

// Follows one game from its launch to its first picture. The game's own page measures the progress.
// `speaks`: every page this launcher opens talks to it before it has loaded, so one that never says a word is an error page.
export function useGameLoading(launch, frameRef, frameOrigin, {speaks = false} = {}) {
  const [loading, setLoading] = useState(WAITING);
  const heard = useRef(false);
  const {stage} = loading;
  useLayoutEffect(() => {
    setLoading(WAITING);
    heard.current = false;
    if (!launch) return undefined;
    const receive = ({origin, source, data}) => {
      if (origin !== frameOrigin || source !== frameRef.current?.contentWindow) return;
      heard.current = true;
      if (data?.type === 'cozy-game-ready' || data?.type === 'cozy-game-painted') {
        setLoading((now) => {
          if (data.type === 'cozy-game-painted' && (now.stage === 'ready' || (now.stage === 'stuck' && !now.blank && !now.silent))) return now;
          return {...now, stage: 'ready', at: 1, blank: false, silent: false};
        });
      }
      if (data?.type === 'cozy-game-failed') setLoading((now) => ({...now, stage: 'stuck', blank: false, silent: false, midPlay: data.midPlay === true, scriptMissing: data.scriptMissing === true, errorClass: data.scriptMissing === true ? 'network' : 'game_error', evidence: readEvidence(data), more: String(data.text || ''), again: true}));
      if (data?.type === 'cozy-game-progress' && Number.isFinite(data.at)) {
        setLoading((now) => (now.stage === 'ready' ? now : {
          stage: data.failed ? 'stuck' : 'loading',
          at: Math.max(now.at, Math.min(1, data.at)),
          label: String(data.label || ''),
          more: String(data.more || ''),
          again: Boolean(data.again),
        }));
      }
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [launch, frameRef, frameOrigin]);
  useEffect(() => {
    if (!launch) return undefined;
    const limits = {opening: [OPEN_LIMIT_MS, 'stuck'], loaded: [SILENT_LIMIT_MS, 'unsure'], loading: [FROZEN_LIMIT_MS, 'loading']};
    if (!limits[stage]) return undefined;
    const [wait, next] = limits[stage];
    const silent = () => stage === 'loaded' && speaks && !heard.current;
    // `blank`: not even the page of the game came, which another frame in this tab may not get either.
    const timer = setTimeout(() => setLoading((now) => (
      now.stage === stage ? {...now, stage: silent() ? 'stuck' : next, again: true, blank: stage === 'opening', silent: silent()} : now
    )), wait);
    return () => clearTimeout(timer);
  }, [launch, stage, loading.at, speaks]);
  const loaded = useCallback(() => setLoading((now) => (now.stage === 'opening' ? {...now, stage: 'loaded'} : now)), []);
  // The server refused the game's page, so the frame holds an error page and not a silent game.
  const refused = useCallback((errorClass) => setLoading((now) => (now.stage === 'loaded' && !heard.current ? {...now, stage: 'stuck', silent: true, errorClass, again: true} : now)), []);
  return [loading, loaded, refused];
}

// The meadow is for small children: Kids games, and Pokémon because it downloads so much.
const isForChildren = (game) => PLAY_AT_ONCE.has(game?.id) || String(game?.group || '').trim().toLowerCase() === 'kids';

export default function GameLoading({game, loading = WAITING, art = null, muted = false, waitingRoom: hasRoom = isForChildren(game), onRetry, children}) {
  const look = {...PLAIN, ...game?.loading};
  const [slow, setSlow] = useState(false);
  const [asked, setAsked] = useState(0);
  const [came, setCame] = useState(false);
  const [lost, setLost] = useState(false);
  const [pops, setPops] = useState([]);
  const popId = useRef(0);
  const stuck = loading.stage === 'stuck';
  const [waited, setWaited] = useState(false);
  const waitingRoom = hasRoom && !stuck && (waited || PLAY_AT_ONCE.has(game?.id));
  const link = resolveThumb(game);
  // Drawn here instead when the picture did not come either.
  const thumb = art && (lost || (stuck && !came)) ? null : link;
  useEffect(() => {
    const began = performance.now();
    const creep = setInterval(() => setAsked(FIRST_STEP * (1 - Math.exp((began - performance.now()) / 1500))), 200);
    const playTimer = setTimeout(() => setWaited(true), PLAY_WAIT_MS);
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => { clearInterval(creep); clearTimeout(playTimer); clearTimeout(timer); };
  }, []);
  const spawnPop = useCallback((event) => {
    if (stuck || waitingRoom || event.target?.closest?.('button')) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const id = ++popId.current;
    setPops((prev) => [...prev.slice(-7), {id, x, y}]);
  }, [stuck, waitingRoom]);
  const best = useRef(0);
  best.current = Math.max(best.current, asked, loading.at);
  const at = best.current;
  const whole = loading.stage === 'ready' ? 100 : Math.min(99, Math.round(at * 100));
  const step = loading.label || look.says[Math.min(look.says.length - 1, Math.floor(at * look.says.length))];
  const more = loading.more
    || (stuck ? 'The game did not open. Check your internet, then try again.' : slow && 'Still loading. The first time takes the longest.');
  const colours = Object.fromEntries(COLOURS.map((name) => [`--load-${name}`, look[name]]));
  const picture = (name) => (thumb ? <img className={name} src={thumb} alt="" onLoad={() => setCame(true)} onError={() => setLost(true)} /> : <div className={name}>{art}</div>);
  return (
    <div
      className={`cozy-load${stuck ? ' is-failed' : ''}${waitingRoom ? ' has-room' : ''}`}
      style={{...colours, '--load-at': at}}
      onPointerDown={spawnPop}
    >
      {waitingRoom && <WaitingRoomGame muted={muted} />}
      {thumb && look.ink === '#FFFFFF' && <img className="cozy-load-back" src={thumb} alt="" />}
      <span className="cozy-load-sky" aria-hidden="true">
        {ORBS.map((orb, i) => <i key={i} style={{'--x': orb.x, '--s': orb.s, '--d': orb.d, '--o': orb.o}} />)}
      </span>
      <span className="cozy-load-pops" aria-hidden="true">
        {pops.map(({id, x, y}) => <span key={id} className="cozy-load-pop" style={{left: x, top: y}} />)}
      </span>
      <div className="cozy-load-head">
        {(thumb || art) && <div className={`cozy-load-art${thumb ? '' : ' is-drawn'}`}>{picture('cozy-load-grey')}{picture('cozy-load-lit')}</div>}
        <p className="cozy-load-title">{game?.title || 'Game'}</p>
        <div className="cozy-load-bar" role="progressbar" aria-label={`Loading ${game?.title || 'game'}`} aria-valuemin="0" aria-valuemax="100" aria-valuenow={whole}><i /></div>
        <p className="cozy-load-step">
          <span>{step}</span>
          <span className="cozy-load-dots" aria-hidden="true"><i /><i /><i /></span>
          <b>{whole}%</b>
        </p>
        <p className="cozy-load-more" role="status">{more || ''}</p>
        {onRetry && (loading.again || stuck) && <button className="cozy-load-again" type="button" onClick={onRetry}>Try again</button>}
      </div>
      {children}
    </div>
  );
}
