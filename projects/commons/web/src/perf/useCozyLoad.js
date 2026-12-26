import {useCallback, useEffect, useRef, useState} from 'react';
import {createLoadTracker} from '@cozy/perf/progress.mjs';
import {makeIncident} from './incident.js';

// How long a load spent in each stage it went through, up to now for the one it is in.
function stageClock() {
  const marks = [];
  return {
    see(stage) { if (marks.at(-1)?.stage !== stage) marks.push({stage, at: performance.now()}); },
    read: () => Object.fromEntries(marks.filter(({stage}) => stage !== 'ready')
      .map(({stage, at}, index) => [`${stage}_ms`, (marks[index + 1]?.at ?? performance.now()) - at])),
  };
}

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
    const times = stageClock();
    const onChange = (state) => {
      times.see(state.stage);
      if (mine === run.current) setLoad(state);
    };
    tracker.current = {...createLoadTracker({limits: limitsRef.current, ...options, onChange}), stageTimes: times.read};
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
