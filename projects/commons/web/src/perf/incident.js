import {classifyError, encodePhotoCode, formatIncidentStamp} from '@cozy/perf/photoCode.mjs';
import {newTraceId, requestIdFor} from '@cozy/perf/trace.mjs';

// The commit that nginx serves, written into index.html by the web Dockerfile. Null in a local build.
export function buildSha() {
  const sha = document.querySelector('meta[name="cozy-build"]')?.content;
  return /^[0-9a-f]{7,40}$/.test(sha || '') ? sha : null;
}

export const stampFor = ({code, at}) => formatIncidentStamp({code, at, build: buildSha() || __APP_BUILD_ID__});

// Pages turn a failed fetch into a sentence for the player, and keep the real error as its cause.
export function errorClassOf(error) {
  return error?.errorClass || classifyError(error?.cause || error || {});
}

export function makeIncident(stage, errorClass, trace = newTraceId()) {
  return {code: encodePhotoCode({stage, errorClass, trace}), at: Date.now(), errorClass, trace};
}

export const isIncident = (load) => ['stuck', 'error'].includes(load?.status);

export function traceIds(trace = newTraceId()) {
  let seq = 0;
  return {trace, next: () => requestIdFor(trace, ++seq)};
}
