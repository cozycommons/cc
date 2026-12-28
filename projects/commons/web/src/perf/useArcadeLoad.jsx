import React, {useCallback, useEffect, useRef, useState} from 'react';
import {getUrl} from '../api';
import {createTrail, faultOf, forensicsOf, scrub} from './forensics.js';
import {errorClassOf, makeIncident, traceIds} from './incident.js';
import {makeLaunchId, navigationType, packageDigest, postLoadReport} from './loadFacts.js';
import IncidentStamp from './IncidentStamp.jsx';

// One launch from an Arcade page: ids for its requests, and at most one report of how it ended.
export function useArcadeLoad(session, group = 'unknown') {
  const token = useRef(null);
  token.current = session?.access_token || null;
  const [incident, setIncident] = useState(null);
  const trailRef = useRef(null);

  useEffect(() => {
    const gone = new AbortController();
    const {signal} = gone;
    for (const kind of ['online', 'offline']) window.addEventListener(kind, () => trailRef.current?.add(kind), {signal});
    document.addEventListener('visibilitychange', () => trailRef.current?.add(document.hidden ? 'hidden' : 'visible'), {signal});
    return () => gone.abort();
  }, []);

  const begin = useCallback((game, version) => {
    const {trace, next} = traceIds();
    const startedAt = performance.now();
    const launchId = makeLaunchId();
    const elapsed = () => performance.now() - startedAt;
    let requestId = null;
    let sessionMs = null;
    let done = false;
    let failed = null;
    const trail = createTrail(startedAt);
    trail.add('launch', game);
    trailRef.current = trail;
    // A failure after the game was ready is still one that someone sees.
    const report = (outcome, extra, forensics) => {
      if (!forensics && done) return;
      done = true;
      postLoadReport({
        api: getUrl().replace(/\/+$/, ''),
        token: token.current,
        forensics,
        report: {
          launch_id: launchId, game, surface: 'arcade', entry_source: 'direct', group, outcome, trace,
          nav_type: navigationType(), package: packageDigest(version), session_ms: sessionMs, request_id: requestId, ...extra,
        },
      });
    };
    setIncident(null);
    return {
      nextId: () => { requestId = next(); return requestId; },
      session: () => { sessionMs = elapsed(); trail.add('session'); },
      // The game opens as its own page, so this page never sees it become playable.
      left: () => report('loaded'),
      ready: () => { trail.add('ready'); report('ready', {ready_ms: elapsed()}); },
      abandoned: () => report('aborted', {abandoned_ms: elapsed()}),
      // `evidence` is what the game's page said it saw, as `readEvidence` returns it.
      fail(error, message = error?.message, evidence = undefined) {
        // A launch is reported once, so what goes wrong after that keeps the code that was reported.
        if (failed) {
          setIncident({...failed, message});
          return;
        }
        const stage = done ? 'play' : sessionMs === null ? 'connect' : 'warm';
        const found = makeIncident(stage, errorClassOf(error), trace);
        const outcome = sessionMs !== null ? 'stuck' : found.errorClass === 'timeout' ? 'session_timeout' : 'session_error';
        if (sessionMs === null) sessionMs = elapsed();
        failed = found;
        const said = scrub(message || 'launch failed', 160);
        trail.add('failed', `${stage} ${found.errorClass}`);
        report(outcome, {photo_code: found.code, error: said},
          forensicsOf({trail, evidence, fault: error instanceof Error ? faultOf(error.cause || error) : said}));
        setIncident({...found, message});
      },
    };
  }, [group]);

  // Tied to the sentence on screen, so a later error from something else never shows an old code.
  const stamp = (message) => Boolean(message) && incident?.message === message && (
    <> <IncidentStamp code={incident.code} at={incident.at} /></>
  );
  return {begin, stamp, incident};
}
