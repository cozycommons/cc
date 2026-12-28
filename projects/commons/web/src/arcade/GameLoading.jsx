import React, {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {resolveThumb} from './gameLinks.js';
import '../../../backend/arcade/game_web/cozy-load.css';

const OPEN_LIMIT_MS = 20000;
const SILENT_LIMIT_MS = 8000;
const FROZEN_LIMIT_MS = 45000;
const SLOW_MS = 9000;
const FIRST_STEP = 0.04;
const PLAIN = {
  from: '#8FD3F0', to: '#D9F1F4', accent: '#EFA63A', ink: '#3B322B', ring: '#FFFDF7', on: '#2B211B',
  says: ['Getting the game', 'Setting it up', 'Nearly there'],
};
const COLOURS = ['from', 'to', 'accent', 'ink', 'ring', 'on'];
const WAITING = {stage: 'opening', at: 0, label: '', more: '', again: false};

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
      if (data?.type === 'cozy-game-failed') setLoading((now) => ({...now, stage: 'stuck', blank: false, silent: false, scriptMissing: data.scriptMissing === true, errorClass: data.scriptMissing === true ? 'network' : 'game_error', more: String(data.text || ''), again: true}));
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

export default function GameLoading({game, loading = WAITING, art = null, onRetry, children}) {
  const look = {...PLAIN, ...game?.loading};
  const [slow, setSlow] = useState(false);
  const [asked, setAsked] = useState(0);
  const [came, setCame] = useState(false);
  const [lost, setLost] = useState(false);
  const stuck = loading.stage === 'stuck';
  const link = resolveThumb(game);
  // Drawn here instead when the picture did not come either.
  const thumb = art && (lost || (stuck && !came)) ? null : link;
  useEffect(() => {
    const began = performance.now();
    const creep = setInterval(() => setAsked(FIRST_STEP * (1 - Math.exp((began - performance.now()) / 1500))), 200);
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => { clearInterval(creep); clearTimeout(timer); };
  }, []);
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
    <div className={`cozy-load${stuck ? ' is-failed' : ''}`} style={{...colours, '--load-at': at}}>
      {thumb && look.ink === '#FFFFFF' && <img className="cozy-load-back" src={thumb} alt="" />}
      {(thumb || art) && <div className={`cozy-load-art${thumb ? '' : ' is-drawn'}`}>{picture('cozy-load-grey')}{picture('cozy-load-lit')}</div>}
      <p className="cozy-load-title">{game?.title || 'Game'}</p>
      <div className="cozy-load-bar" role="progressbar" aria-label={`Loading ${game?.title || 'game'}`} aria-valuemin="0" aria-valuemax="100" aria-valuenow={whole}><i /></div>
      <p className="cozy-load-step"><span>{step}</span><b>{whole}%</b></p>
      <p className="cozy-load-more" role="status">{more || ''}</p>
      {onRetry && (loading.again || stuck) && <button className="cozy-load-again" type="button" onClick={onRetry}>Try again</button>}
      {children}
    </div>
  );
}
