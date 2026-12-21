import { useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

const STORAGE_KEY = 'dice.ui.v2';

export function readDiceV2Enabled() {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeDiceV2Enabled(enabled) {
  try {
    if (enabled) {
      window.localStorage.setItem(STORAGE_KEY, '1');
    } else {
      window.localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    return;
  }
}

export function canToggleDiceV2(auth) {
  if (import.meta.env.VITE_DICE_LOCAL_HARNESS === 'true') return true;
  if (import.meta.env.DEV) return true;
  return Boolean(auth?.isAdmin || readDiceV2Enabled());
}

export function useDiceV2Flag({ game }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [enabled, setEnabledState] = useState(readDiceV2Enabled);
  const param = new URLSearchParams(location.search).get('v2');
  const classic = param === '0' || param === 'false';
  const preview = param === '1' || param === 'true';

  useEffect(() => {
    if (game || param === null) return;
    if (classic || preview) {
      writeDiceV2Enabled(preview);
      setEnabledState(preview);
    }
    const params = new URLSearchParams(location.search);
    params.delete('v2');
    const cleanSearch = params.toString();
    navigate(
      { pathname: location.pathname, search: cleanSearch ? `?${cleanSearch}` : '', hash: location.hash },
      { replace: true },
    );
  }, [game, param, classic, preview, location.hash, location.pathname, location.search, navigate]);

  const setEnabled = useCallback((next) => {
    const value = Boolean(next);
    writeDiceV2Enabled(value);
    setEnabledState(value);
  }, []);

  return { enabled: game ? enabled : !classic && (preview || enabled), classic, setEnabled };
}
