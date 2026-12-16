import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getWorkoutAccount } from './account.js';
import { queryExpiresAt, subscribeKey, subscribeRevalidate } from './queryCache.js';

export function useWorkoutQuery(peek, load, { enabled = true } = {}) {
  const [failure, setFailure] = useState(null);
  const reload = useRef(null);
  const account = getWorkoutAccount();
  const { key } = peek();
  const subscribe = useCallback(listener => subscribeKey(account, key, listener), [account, key]);
  const data = useSyncExternalStore(subscribe, () => peek().data);
  const updatedAt = useSyncExternalStore(subscribe, () => peek().updatedAt);
  const hasData = data !== undefined;

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let attempt = 0;
    let requestedMissingData = false;

    function revalidate(forceRefresh = false, skipRepeatedMiss = false) {
      const cached = peek();
      if (cached.hasData) requestedMissingData = false;
      if (!forceRefresh && (cached.fresh || (skipRepeatedMiss && requestedMissingData))) return;
      requestedMissingData = !cached.hasData;
      const request = ++attempt;
      setFailure(previous => previous?.peek === peek ? null : previous);
      void load({ forceRefresh, isBackground: cached.hasData }).catch(error => {
        if (active && request === attempt && error.name !== 'AbortError') setFailure({ peek, error });
      });
    }

    reload.current = revalidate;
    const unsubscribe = subscribeRevalidate((id, matches) => {
      if (id === undefined || (id === account && matches(key))) revalidate();
    });
    return () => {
      active = false;
      reload.current = null;
      unsubscribe();
    };
  }, [account, enabled, key, peek, load]);

  useEffect(() => {
    if (!enabled) return;
    reload.current?.(false, true);
    if (!hasData) return;
    const expiresAt = queryExpiresAt(account, key);
    const delay = expiresAt === null ? 0 : Math.max(0, expiresAt - Date.now());
    const timer = setTimeout(() => reload.current?.(), delay);
    return () => clearTimeout(timer);
  }, [account, enabled, hasData, key, load, peek, updatedAt]);

  const error = failure?.peek === peek ? failure.error : null;
  return { data, error, loading: enabled && data === undefined && !error, retry: () => reload.current?.(true) };
}
