import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkPublicFlashHold, checkSharedFlashHold, listMatchNotes } from './coachApi.js';

function respond(body, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('signed-out coach calls', () => {
  it('return parsed bodies for public and shared flash holds and notes', async () => {
    const fetch = vi.fn((url) => respond({ url }));
    vi.stubGlobal('fetch', fetch);

    expect((await checkPublicFlashHold({ x: 1 })).url).toMatch(/\/coach\/public\/flash\/hold$/);
    expect((await checkSharedFlashHold('tok en', { x: 1 })).url).toMatch(/\/coach\/shared\/tok%20en\/flash\/hold$/);
    expect((await listMatchNotes('m1', { shareToken: 's1' })).url).toMatch(/\/coach\/shared\/s1\/notes$/);
    expect((await listMatchNotes('m1')).url).toMatch(/\/coach\/public\/matches\/m1\/notes\?game_id=valorant$/);
    expect(fetch.mock.calls[0][1].method).toBe('POST');
  });

  it('surfaces the API detail on errors', async () => {
    vi.stubGlobal('fetch', vi.fn(() => respond({ detail: 'Match not found' }, 404)));
    await expect(listMatchNotes('m1')).rejects.toThrow('Match not found');
  });
});
