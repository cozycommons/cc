import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

const STORAGE_KEY = 'dice.ui.v2';

export function clearStaleDiceV2Flag() {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    return;
  }
}

export function useDiceV2Flag() {
  const location = useLocation();
  const navigate = useNavigate();
  const param = new URLSearchParams(location.search).get('v2');

  useEffect(() => {
    clearStaleDiceV2Flag();
    if (param === null) return;
    const params = new URLSearchParams(location.search);
    params.delete('v2');
    const cleanSearch = params.toString();
    navigate(
      { pathname: location.pathname, search: cleanSearch ? `?${cleanSearch}` : '', hash: location.hash },
      { replace: true },
    );
  }, [param, location.hash, location.pathname, location.search, navigate]);
}
