import {afterEach, describe, expect, it, vi} from 'vitest';
import {coverState, describeLaunch, startChecks} from './launchChecks.js';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); document.body.innerHTML = ''; });

const BLANK = {signedIn: true, sessionMs: 345, htmlMs: null, waitedMs: 20_010, checks: null, cover: 'missing', retries: 1, error: 'stalled'};

describe('what a failed launch says about itself', () => {
  it('tells a page that never came from a server that is down', () => {
    expect(describeLaunch({...BLANK, checks: {api: {ok: true, status: 200, ms: 82}, game: {ok: true, status: 200, ms: 310}}})).toEqual([
      'Signed in · ticket in 0.34 s · no game page after 20 s', 'Server answers in 0.08 s · game page answers in 0.31 s', 'stalled · picture missing · try 2',
    ]);
    expect(describeLaunch({...BLANK, checks: {api: {ok: false, status: null, ms: null}, game: {ok: false, status: 404, ms: 90}}})[1])
      .toBe('Server does not answer · game page says 404');
    expect(describeLaunch({...BLANK, signedIn: false, sessionMs: null, cover: undefined, retries: 0})).toEqual(['Signed out · no ticket after 20 s', 'stalled · try 1']);
  });

  it('asks without the player\'s cookies, and a request that hangs is no answer', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((url, {signal}) => (url.endsWith('/health') ? Promise.resolve({ok: true, status: 200})
      : new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); }))));
    const found = startChecks('https://api.test', 'https://api.test/arcade/w/x/');
    await vi.advanceTimersByTimeAsync(4100);
    expect(found).toMatchObject({api: {ok: true, status: 200}, game: {ok: false, status: null}});
    expect(fetch.mock.calls.every(([, options]) => options.credentials === 'omit')).toBe(true);
  });

  it('knows a picture that never came', () => {
    expect(coverState()).toBeUndefined();
    document.body.innerHTML = '<img class="cozy-load-lit" src="/x.png">';
    expect(coverState()).toBe('missing');
    document.body.innerHTML = '<div class="cozy-load-lit"></div>';
    expect(coverState()).toBe('drawn');
  });
});
