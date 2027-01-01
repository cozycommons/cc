import {loadEngine} from './tetris-engine.mjs';

/** Game time that passes before each lock, for the engine's search and its moves alike. */
export const MS_PER_PIECE = 600;

/** Search settings by purpose. The page names one, so no request can ask for an endless search. */
export const PRESETS = {
  live: {depth: 3, width: 60, extension: 1, ms_per_piece: MS_PER_PIECE},
  deep: {depth: 5, width: 200, extension: 2, ms_per_piece: MS_PER_PIECE},
};
const LANES = ['play', 'live', 'ghost', 'why', 'review'];
const OPERATIONS = ['search', 'explainMove', 'play', 'ready'];

function coachError(code, message = code) {
  return Object.assign(new Error(message), {code});
}

// The engine names its own refusals, such as IllegalMove. Anything else is a malformed request.
function errorCode(error) {
  if (error.code) return error.code;
  if (error instanceof WebAssembly.RuntimeError || error instanceof RangeError) return 'EngineFailure';
  return /^[A-Z][A-Za-z]+$/.test(error.message) ? error.message : 'InvalidRequest';
}

/** The engine with named presets. `loadBytes` is called once, and again only after a crash. */
export function createWasmCoach(loadBytes) {
  let engine;
  const load = () => (engine ??= Promise.resolve().then(loadBytes).then(loadEngine).catch(error => {
    engine = undefined;
    throw coachError('Unavailable', error.message);
  }));
  const run = async (method, {preset = 'live', ...request}) => {
    if (!Object.hasOwn(PRESETS, preset)) throw coachError('InvalidRequest', 'unknown preset');
    const {[method]: call} = await load();
    try {
      return call({...request, config: PRESETS[preset]});
    } catch (error) {
      const code = errorCode(error);
      if (code === 'EngineFailure') engine = undefined;
      throw coachError(code, error.message);
    }
  };
  return {
    async ready() {
      await load();
      return true;
    },
    search: request => run('search', request),
    /** `inputs` holds every press since the piece appeared, so a request that was replaced loses none. */
    play: request => run('play', request),
    /** `spins` lists what the piece may have scored, likeliest first. The first legal one counts. */
    async explainMove({spins = ['none'], played, ...request}) {
      for (const spin of spins.slice(0, -1)) {
        try {
          return await run('explainMove', {...request, played: {...played, spin}});
        } catch (error) {
          if (error.code !== 'IllegalMove') throw error;
        }
      }
      return run('explainMove', {...request, played: {...played, spin: spins.at(-1)}});
    },
  };
}

/**
 * The worker's side. Each lane keeps only its newest waiting request, and a request that was
 * replaced is answered with `Superseded`. The engine blocks, so the lanes take turns and new
 * messages get in between.
 */
export function serveCoach(coach, post) {
  const waiting = new Map();
  let running = false;
  async function pump() {
    running = true;
    for (;;) {
      await new Promise(resolve => setTimeout(resolve));
      const lane = LANES.find(name => waiting.has(name));
      if (!lane) break;
      const {id, op, request} = waiting.get(lane);
      waiting.delete(lane);
      try {
        post({id, ok: await coach[op](request)});
      } catch (error) {
        post({id, error: {code: errorCode(error), message: error.message}});
      }
    }
    running = false;
  }
  return message => {
    const {id, op, lane, request} = message ?? {};
    if (!LANES.includes(lane) || !OPERATIONS.includes(op) || !request || typeof request !== 'object') {
      post({id, error: {code: 'InvalidRequest', message: 'unknown operation or lane'}});
      return;
    }
    const old = waiting.get(lane);
    if (old) post({id: old.id, error: {code: 'Superseded', message: 'a newer request took its place'}});
    waiting.set(lane, {id, op, request});
    if (!running) pump();
  };
}

/** The page's side: promises over a coach worker. Failures reject with a `code`. */
export function createCoachClient(worker) {
  const pending = new Map();
  let nextId = 0;
  let closed = null;
  let onFailure;
  const close = code => {
    closed = code;
    for (const {reject} of pending.values()) reject(coachError(code));
    pending.clear();
  };
  worker.onmessage = ({data}) => {
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (data.error) request.reject(coachError(data.error.code, data.error.message));
    else request.resolve(data.ok);
  };
  worker.onerror = () => {
    if (closed) return;
    close('Unavailable');
    onFailure?.(coachError('Unavailable'));
  };
  const ask = op => (request, lane = 'live') => new Promise((resolve, reject) => {
    if (closed) {reject(coachError(closed)); return;}
    const id = ++nextId;
    pending.set(id, {resolve, reject});
    worker.postMessage({id, op, lane, request});
  });
  return {
    /** Nothing is answered any more: the worker crashed or was closed. */
    get closed() {return closed !== null;},
    onFailure(listener) {onFailure = listener;},
    ready: () => ask('ready')({}, 'review'),
    search: ask('search'),
    explainMove: ask('explainMove'),
    play: request => ask('play')(request, 'play'),
    close() {
      onFailure = null;
      close('Closed');
      worker.terminate();
    },
  };
}

export function startCoach() {
  return createCoachClient(new Worker(new URL('./practice-worker.js', import.meta.url), {type: 'module'}));
}
