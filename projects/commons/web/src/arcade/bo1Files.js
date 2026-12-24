import { useEffect, useRef, useState } from 'react';
import { knows } from '../../../backend/arcade/bo1_web/parts.mjs';

const RESEND_MS = 5000;

// Safari gives a page inside this one its own file store, so the game would download everything again. Only Chromium
// browsers name themselves this way, and there the store is shared.
export const sharesGameFiles = () => Boolean(navigator.userAgentData) && !navigator.connection?.saveData;

// Percent of this map's files already on this computer, or undefined while nothing is known.
export function useBo1Files({ api, enabled, token, mode, map }) {
  const [kept, setKept] = useState({});
  const wanted = useRef(null);
  const send = useRef(() => {});
  const on = Boolean(enabled && token && knows(mode, map) && sharesGameFiles());

  useEffect(() => { wanted.current = { token, mode, map }; }, [token, mode, map]);

  useEffect(() => {
    if (!on) return undefined;
    const origin = new URL(api).origin;
    const frame = document.createElement('iframe');
    let retry = null;
    send.current = () => frame.contentWindow?.postMessage({ type: 'bo1-keep', ...wanted.current }, origin);
    const hear = ({ source, origin: from, data }) => {
      if (source !== frame.contentWindow || from !== origin) return;
      if (data?.type === 'bo1-keep-open') send.current();
      if (data?.type !== 'bo1-kept' || data.map !== wanted.current.map) return;
      setKept({ map: data.map, percent: data.percent });
      clearTimeout(retry);
      if (data.percent === null) retry = setTimeout(() => send.current(), RESEND_MS);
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

  useEffect(() => { if (on) send.current(); }, [on, mode, map]);

  return on && kept.map === map ? kept.percent : undefined;
}

export function useShareFiles({ request, room, userId, percent }) {
  useEffect(() => {
    const me = room?.members.find((m) => m.user_id === userId);
    if (!me || percent === undefined || (me.files ?? null) === percent) return;
    request(`bo1/rooms/${encodeURIComponent(room.code)}/files`, 'POST', { map: room.settings.map, percent }).catch(() => {});
  }, [request, room, userId, percent]);
}
