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
    // Storage unavailable (private browsing / restricted context).
  }
}

export function canToggleDiceV2(auth) {
  if (import.meta.env.VITE_DICE_LOCAL_HARNESS === 'true') return true;
  if (import.meta.env.DEV) return true;
  return Boolean(auth?.isAdmin || readDiceV2Enabled());
}

export function useDiceV2Flag() {
  const location = useLocation();
  const navigate = useNavigate();
  const [enabled, setEnabledState] = useState(() => {
    const params = new URLSearchParams(location.search);
    const param = params.get('v2');
    if (param === '1' || param === 'true') {
      writeDiceV2Enabled(true);
      return true;
    }
    if (param === '0' || param === 'false') {
      writeDiceV2Enabled(false);
      return false;
    }
    return readDiceV2Enabled();
  });

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const param = params.get('v2');
    if (param === null) return;
    const next = param === '1' || param === 'true';
    writeDiceV2Enabled(next);
    setEnabledState(next);
    params.delete('v2');
    const cleanSearch = params.toString();
    navigate(
      { pathname: location.pathname, search: cleanSearch ? `?${cleanSearch}` : '', hash: location.hash },
      { replace: true },
    );
  }, [location.hash, location.pathname, location.search, navigate]);

  const setEnabled = useCallback((next) => {
    const value = Boolean(next);
    writeDiceV2Enabled(value);
    setEnabledState(value);
  }, []);

  return { enabled, setEnabled };
}
