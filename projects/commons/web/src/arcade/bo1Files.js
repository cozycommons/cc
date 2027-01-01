import { useEffect, useRef, useState } from 'react';
import { knows } from '../../../backend/arcade/bo1_web/parts.mjs';

const TRY_AGAIN_MS = [5000, 30000, 120000];
const WANTED = 'cozy-bo1-early-files';

export function readWantsFiles() {
  try {
    return localStorage.getItem(WANTED) === '1';
  } catch {
    return false;
  }
}

export function saveWantsFiles(wants) {
  try {
    if (wants) localStorage.setItem(WANTED, '1');
    else localStorage.removeItem(WANTED);
  } catch {
    return wants;
  }
  return wants;
}

// Safari gives a page inside this one its own file store, so the game would download everything again. Only Chromium
// browsers name themselves this way, and there the store is shared. A desktop browser cannot
// tell a phone hotspot from a home line, so the player asks for the download.
export function canGetFiles() {
  const { userAgentData: brand, connection } = navigator;
  return Boolean(brand) && !brand.mobile && !connection?.saveData && connection?.type !== 'cellular';
}

// percent: how many of this map's files are already on this computer, or undefined while nothing is known.
export function useBo1Files({ api, enabled, wants, token, hasToken = Boolean(token), mode, map }) {
  const [kept, setKept] = useState({});
  const wanted = useRef(null);
  const send = useRef(() => {});
  const tries = useRef(0);
  const offered = Boolean(enabled && hasToken && knows(mode, map) && canGetFiles());
  const on = Boolean(offered && wants && token);

  useEffect(() => { wanted.current = { token, mode, map }; }, [token, mode, map]);

  useEffect(() => {
    if (!on) return undefined;
    const origin = new URL(api).origin;
    const frame = document.createElement('iframe');
    let retry = null;
    send.current = () => {
      clearTimeout(retry);
      frame.contentWindow?.postMessage({ type: 'bo1-keep', ...wanted.current }, origin);
    };
    const hear = ({ source, origin: from, data }) => {
      if (source !== frame.contentWindow || from !== origin) return;
      if (data?.type === 'bo1-keep-open') send.current();
      if (data?.type !== 'bo1-kept' || data.map !== wanted.current.map) return;
      setKept({ map: data.map, percent: data.percent, full: Boolean(data.full) });
      if (data.percent === 100) tries.current = 0;
      if (data.percent !== null || data.full) return;
      clearTimeout(retry);
      retry = setTimeout(() => send.current(), TRY_AGAIN_MS[Math.min(tries.current, TRY_AGAIN_MS.length - 1)]);
      tries.current += 1;
    };
    window.addEventListener('message', hear);
    frame.hidden = true;
    frame.title = 'Black Ops files';
    frame.src = `${api}/arcade/bo1/web/keep`;
    document.body.append(frame);
    return () => {
      clearTimeout(retry);
      window.removeEventListener('message', hear);
      frame.remove();
      send.current = () => {};
    };
  }, [on, api]);

  useEffect(() => {
    tries.current = 0;
    if (on) send.current();
    return () => setKept({});
  }, [on, mode, map]);

  const known = on && kept.map === map;
  return { offered, on, percent: known ? kept.percent : undefined, full: Boolean(known && kept.full) };
}

// Reports only when the room refreshes, and until the room shows the same number.
export function useShareFiles({ request, room, userId, percent }) {
  const latest = useRef(percent);
  useEffect(() => { latest.current = percent; }, [percent]);
  useEffect(() => {
    const me = room?.members.find((m) => m.user_id === userId);
    if (!me || latest.current === undefined || (me.files ?? null) === latest.current) return;
    request(`bo1/rooms/${encodeURIComponent(room.code)}/files`, 'POST', { map: room.settings.map, percent: latest.current }).catch(() => {});
  }, [request, room, userId]);
}
