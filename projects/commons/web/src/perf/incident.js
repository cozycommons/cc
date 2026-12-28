import {classifyError, encodePhotoCode, formatIncidentStamp} from '@cozy/perf/photoCode.mjs';
import {newTraceId, requestIdFor} from '@cozy/perf/trace.mjs';

// The commit that nginx serves, written into index.html by the web Dockerfile. Null in a local build.
export function buildSha() {
  const sha = document.querySelector('meta[name="cozy-build"]')?.content;
  return /^[0-9a-f]{7,40}$/.test(sha || '') ? sha : null;
}

export function stampFor({code, at}) {
  const build = buildSha() || __APP_BUILD_ID__;
  return {
    text: formatIncidentStamp({code, at, build}),
    compact: `${code} ${new Date(at).toISOString().slice(11, 16)}Z ${build.slice(0, 7)}`,
  };
}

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

export function browserLabel() {
  try {
    const ua = navigator?.userAgent || '';
    const match = /(Edg|OPR|Firefox)\/(\d+)/.exec(ua) || /(Chrome|CriOS|FxiOS)\/(\d+)/.exec(ua)
      || /(Version)\/(\d+).*Safari/.exec(ua);
    if (!match) return undefined;
    const names = {Edg: 'Edge', OPR: 'Opera', CriOS: 'Chrome iOS', FxiOS: 'Firefox iOS', Version: 'Safari'};
    return `${names[match[1]] ?? match[1]} ${match[2]}`;
  } catch {
    return undefined;
  }
}

/** The device's side of a failure, for the line under every photo code. */
export function deviceLine() {
  const minutes = Math.round(performance.now() / 60_000);
  return [browserLabel(), navigator.onLine === false ? 'offline' : 'online', `page open ${minutes || '<1'} min`].filter(Boolean).join(' · ');
}
