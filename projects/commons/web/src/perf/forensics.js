// What a page knows about a launch that failed. It is kept in memory, and leaves only with a failure.
// The secrets are the list of projects/perf/src/contract.ts, held to the same packages/cozy-perf/tests/scrub-vectors.json.
const SECRETS = [
  [/\b(blob|data):[^\s"'`)]+/gi, '$1:'],
  [/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/"'`)?#]*/gi, ''],
  [/\?(?=[^\s"'`)>.])[^\s"'`)]*?(?=(?::\d+){1,2}(?:[\s"'`)]|$)|[\s"'`)]|$)/g, ''],
  [/([\w/.-])#(?=[^\s"'`)])[^\s"'`)]*?(?=(?::\d+){1,2}(?:[\s"'`)]|$)|[\s"'`)]|$)/g, '$1'],
  [/(^|[^a-z0-9_-])(\/?(?:arcade\/[ws]|fridge\/c))\/[^/\s"'`):?#]+/gi, '$1$2/<ticket>'],
  [/\bBearer\s+[^\s"'`,;)]+/gi, 'Bearer <secret>'],
  [/\beyJ[\w-]+(?:\.[\w-]+)*/g, '<secret>'],
  [/(^|[^a-z0-9]|%2F)(?:(?:wl|wp|pt1)\.[\w.-]{6,}|cc[a-z]_[\w-]{6,})/gi, '$1<secret>'],
  [/\b([\w-]{0,20}(?:token|ticket|secret|password|session|signature|profile|auth|code|key))=[^\s"'`&,;)]+/gi, '$1=<secret>'],
  [/\b([\w-]{0,20}(?:token|ticket|secret|password|authorization|cookie|api_?key)["']?\s*:\s*["']?)(?!Bearer)[^\s"'`,;)}]+/gi, '$1<secret>'],
  [/[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63})+/g, '<email>'],
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<ip>'],
  [/\b(?:(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}(?::[0-9a-f]{1,4}){1,7})\b/gi, '<ip>'],
  [/([\\/](?:Users|home)[\\/])[^\\/\s]+/g, '$1<user>'],
];
const FILE_NAME = /^(?:[a-z]+\d{0,3}|\d{1,4})(?:[_-](?:[a-z]+\d{0,3}|\d{1,4}))+$/i;
const BUILT_FILE = /^[a-z_]+-[\w-]{8}$/i;
const MOST = {error_detail: 240, stack: 700, failed_asset: 160, device: 120};
const MOST_CRUMBS = 12;
const MOST_CRUMB = 120;
const MOST_FROM_GAME = 8;
const SAME_MS = 600;
// A beacon holds 4,096 bytes with its ticket and the numbers of the load, and one that is too large is lost whole.
const MOST_JSON = 2900;

export function scrub(value, most) {
  const text = String(value);
  let clean = text.length > 4000 ? text.slice(0, 4000).replace(/\S+$/, '') : text;
  clean = clean.replace(/[^\x20-\x7e\n]/g, ' ');
  for (const [secret, instead] of SECRETS) clean = clean.replace(secret, instead);
  return clean.replace(/[\w-]{20,}/g, (run, at, all) => {
    const named = FILE_NAME.test(run) || (BUILT_FILE.test(run) && /^\.(?:m?js|css|wasm)/.test(all.slice(at + run.length)));
    return run.length >= 40 || (/\d/.test(run) && !named) ? '<id>' : run;
  }).replace(/ {2,}/g, ' ').trim().slice(0, most);
}

const oneLine = (value, most) => scrub(String(value).replace(/\n/g, ' '), most);
const textOr = (value) => (typeof value === 'string' && value ? value : undefined);

/** What a game's page said about its failure. It is another origin, so nothing in it is taken as it comes. */
export function readEvidence(data) {
  const lines = Array.isArray(data?.breadcrumbs) ? data.breadcrumbs.slice(-MOST_CRUMBS) : [];
  const crumbs = lines.map((line) => /^\+(\d{1,6}(?:\.\d+)?)s (.+)$/.exec(typeof line === 'string' ? line.slice(0, 400) : '')).filter(Boolean)
    .map(([, seconds, said]) => ({at: Number(seconds) * 1000, said: oneLine(said, MOST_CRUMB)}));
  const now = performance.now();
  const clock = Number.isFinite(data?.clock) ? data.clock * 1000 : Math.max(0, ...crumbs.map(({at}) => at));
  return {
    error_detail: textOr(data?.errorDetail) && oneLine(data.errorDetail, MOST.error_detail),
    stack: textOr(data?.stack) && scrub(data.stack, MOST.stack),
    failed_asset: textOr(data?.failedAsset) && oneLine(data.failedAsset, MOST.failed_asset),
    // Its clock started when its page did, so its times are put on the clock of this page.
    crumbs: crumbs.map(({at, said}) => ({at: now - clock + at, said})),
  };
}

export const faultOf = (error) => oneLine(`${error?.name || 'Error'}: ${error?.message || 'no message'}`, MOST.error_detail);

/** Such as `390x844 dpr=3 pwa=1 mem=4g conn=4g online=1`. Sizes and kinds only, nothing that names a device. */
export function deviceFacts() {
  try {
    const {deviceMemory, connection, onLine, standalone} = navigator;
    const pwa = standalone === true || window.matchMedia?.('(display-mode: standalone)')?.matches === true;
    return oneLine([
      `${window.innerWidth}x${window.innerHeight}`, `dpr=${Math.round((window.devicePixelRatio || 1) * 100) / 100}`, `pwa=${Number(pwa)}`,
      deviceMemory && `mem=${deviceMemory}g`, connection?.effectiveType && `conn=${connection.effectiveType}`, `online=${Number(onLine !== false)}`,
    ].filter(Boolean).join(' '), MOST.device);
  } catch {
    return undefined;
  }
}

/** The steps of one launch, by the clock of this page. `began` is where its `+0.0s` is. */
export function createTrail(began = performance.now()) {
  let crumbs = [];
  return {
    add(kind, text = '') {
      const said = oneLine(`${kind}${text && ':'}${text}`, MOST_CRUMB);
      if (crumbs.at(-1)?.said !== said) crumbs = [...crumbs, {at: performance.now(), said}].slice(-MOST_CRUMBS);
    },
    /** With what the game's page saw, in the order it happened. Both see the network go, and that is told once. */
    lines(evidence) {
      const game = (evidence?.crumbs ?? []).slice(-MOST_FROM_GAME);
      const own = crumbs.filter(({at, said}) => !game.some((each) => each.said === said && Math.abs(each.at - at) < SAME_MS));
      return [...own.slice(game.length - MOST_CRUMBS), ...game].sort((a, b) => a.at - b.at)
        .map(({at, said}) => `+${(Math.max(0, at - began) / 1000).toFixed(1)}s ${said}`.slice(0, MOST_CRUMB));
    },
  };
}

/** The fields of a failure for Perf. The oldest steps go first when it is too much for one beacon. */
export function forensicsOf({trail, evidence, fault}) {
  const {crumbs: _crumbs, ...known} = evidence ?? {};
  const facts = {...known, error_detail: known.error_detail || fault, device: deviceFacts(), breadcrumbs: trail?.lines(evidence)};
  while (facts.breadcrumbs?.length && JSON.stringify(facts).length > MOST_JSON) facts.breadcrumbs.shift();
  return facts;
}
