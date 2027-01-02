import React, { useEffect, useRef, useState } from 'react';
import { canGetFiles } from './bo1Files';

const TITLE = 'Battlefront background cache';
const SETTLE_MS = 1200;
// How long an address must still be good for when it is used again for another map.
const FRESH_MS = 10 * 60 * 1000;

const isFresh = (minted) => Boolean(minted?.preload_url) && minted.expires_at * 1000 - Date.now() > FRESH_MS;

/**
 * Downloads a map's files into the game page's own store, through a hidden page on the origin the game opens on.
 * Without a `map` there is no frame. The game downloads whatever is missing by itself.
 */
export function useOpenbfPreload({ request, map }) {
  const [frame, setFrame] = useState(null);
  const [progress, setProgress] = useState(null);
  const frameRef = useRef(null);
  const mintedRef = useRef(null);
  const mintingRef = useRef(null);
  const wanted = canGetFiles() ? map : null;

  useEffect(() => {
    if (!wanted) return undefined;
    let left = false;
    const id = setTimeout(async () => {
      try {
        if (!isFresh(mintedRef.current)) {
          mintingRef.current ??= request('openbf/preload', 'POST').finally(() => { mintingRef.current = null; });
          mintedRef.current = await mintingRef.current;
        }
        if (left || !isFresh(mintedRef.current)) return;
        const url = new URL(mintedRef.current.preload_url);
        url.searchParams.set('map', wanted);
        setFrame({ map: wanted, src: url.toString(), origin: url.origin });
      } catch {
        // The launch downloads everything itself, and reports what is wrong.
      }
    }, SETTLE_MS);
    return () => {
      left = true;
      clearTimeout(id);
      setFrame(null);
      setProgress(null);
    };
  }, [request, wanted]);

  useEffect(() => {
    if (!frame) return undefined;
    const hear = ({ source, origin, data }) => {
      if (origin !== frame.origin || !frameRef.current || source !== frameRef.current.contentWindow) return;
      if (data?.type !== 'cozy-openbf-preload' || data.map !== frame.map || ![data.cachedMb, data.totalMb].every(Number.isFinite)) return;
      const done = data.done === true;
      setProgress({
        map: data.map,
        cachedMb: data.cachedMb,
        totalMb: data.totalMb,
        done,
        ready: done && data.engineReady === true && data.totalMb > 0 && data.cachedMb >= data.totalMb - 0.1,
      });
    };
    window.addEventListener('message', hear);
    return () => window.removeEventListener('message', hear);
  }, [frame]);

  // Not shown for a launch or for another map, even in the render before the effect above has cleaned up.
  return {
    progress: wanted && progress?.map === wanted ? progress : null,
    frame: wanted && frame?.map === wanted ? (
      <iframe
        ref={frameRef}
        key={frame.src}
        src={frame.src}
        title={TITLE}
        className="openbf-preload-frame"
        width="0"
        height="0"
        aria-hidden="true"
        tabIndex={-1}
        referrerPolicy="strict-origin"
      />
    ) : null,
  };
}

export function preloadLabel(progress, mapLabel) {
  if (!progress) return '';
  if (progress.ready) return `${mapLabel} cached · Fast launch`;
  // Part of it could not be stored, or the game is open in another tab. The game downloads the rest itself.
  if (progress.done || !progress.totalMb) return '';
  return `Caching ${mapLabel} · ${Math.round(progress.cachedMb)} / ${Math.round(progress.totalMb)} MB`;
}
