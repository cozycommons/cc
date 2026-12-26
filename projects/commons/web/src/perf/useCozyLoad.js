import {useCallback, useEffect, useRef, useState} from 'react';
import {createLoadTracker} from '@cozy/perf/progress.mjs';
import {makeIncident} from './incident.js';

export function useCozyLoad(limits) {
  const [load, setLoad] = useState(null);
  const tracker = useRef(null);
  const run = useRef(0);
  const limitsRef = useRef(limits);

  const drop = useCallback(() => {
    run.current += 1;
    tracker.current?.dispose();
    tracker.current = null;
  }, []);
  const end = useCallback(() => {
    drop();
    setLoad(null);
  }, [drop]);
  const begin = useCallback((options) => {
    drop();
    const mine = run.current;
    const onChange = (state) => { if (mine === run.current) setLoad(state); };
    tracker.current = createLoadTracker({limits: limitsRef.current, ...options, onChange});
    return tracker.current;
  }, [drop]);
  // A crash during play has no load left to fail, so it gets a code of its own on the same trace.
  const fail = useCallback((errorClass) => {
    const now = tracker.current?.state();
    if (!now || now.status === 'ready') return makeIncident('play', errorClass, now?.trace);
    return tracker.current.fail(errorClass);
  }, []);
  useEffect(() => drop, [drop]);

  return {load, begin, end, fail};
}
