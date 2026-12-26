import { describe, expect, it } from 'vitest';
import { peopleOf, rowState, shareRows, withoutVersion } from './sharing.js';

const lib = (library_id, label, app, published_at, more = {}) => ({
  library_id, label, app, published_at, kind: app === 'arcade' ? 'game' : 'media', bytes: 10, ...more,
});

describe('sharing rows', () => {
  it('drops only version endings from a label', () => {
    expect(['openbf-web-paks-v4', 'pokemon-gen1-20261224', 'sprout-dict-69178e1b6adb', 'sprout-extra-videos-2', 'pokemon-gen1'].map(withoutVersion))
      .toEqual(['openbf-web-paks', 'pokemon-gen1', 'sprout-dict', 'sprout-extra-videos-2', 'pokemon-gen1']);
  });

  it('makes one row a game from the newest of each label, and never offers what others shared', () => {
    const rows = shareRows([
      lib('p1', 'pokemon-gen1', 'arcade', '2026-12-23T00:00:00Z'),
      lib('p2', 'pokemon-gen1', 'arcade', '2026-12-24T00:00:00Z'),
      lib('b1', 'openbf-web-paks-v3', 'arcade', '2026-12-20T00:00:00Z'),
      lib('b2', 'openbf-web-paks-v4', 'arcade', '2026-12-21T00:00:00Z'),
      lib('b3', 'openbf-music', 'arcade', '2026-12-25T00:00:00Z'),
      lib('k1', 'kids-puzzles', 'arcade', '2026-12-25T00:00:00Z'),
      lib('v1', 'Beach day', null, '2026-12-25T00:00:00Z'),
      lib('x1', 'pokemon-gen1', 'arcade', '2026-12-26T00:00:00Z', { shared: true }),
    ]);
    const row = (title) => rows.find((entry) => entry.title === title);
    expect(row('Pokémon')).toMatchObject({ section: 'kids', newest: ['p2'], all: ['p2', 'p1'], older: 1 });
    expect(row('Star Wars Battlefront')).toMatchObject({ section: 'games', newest: ['b3', 'b2'], older: 1, bytes: 20 });
    expect(row('Cozy Kids packs')).toMatchObject({ section: 'kids', newest: ['k1'] });
    expect(row('Beach day')).toMatchObject({ section: 'videos' });
    expect(rows).toHaveLength(4);
  });

  it('says when someone holds only an older copy', () => {
    const [row] = shareRows([
      lib('p1', 'pokemon-gen1', 'arcade', '2026-12-23T00:00:00Z'),
      lib('p2', 'pokemon-gen1', 'arcade', '2026-12-24T00:00:00Z'),
    ]);
    const held = (...ids) => new Map(ids.map((id) => [id, { library_id: id, expires_at: id === 'p2' ? '2027-01-01T00:00:00Z' : null }]));
    expect(rowState(row, held())).toEqual({ state: 'off', ends: null });
    expect(rowState(row, held('p1'))).toEqual({ state: 'some', ends: null });
    expect(rowState(row, held('p2'))).toEqual({ state: 'on', ends: '2027-01-01T00:00:00Z' });
  });

  it('collects each person once', () => {
    const people = peopleOf([
      { library_id: 'a', grantee_user_id: 'u1', grantee_name: 'Robin' },
      { library_id: 'b', grantee_user_id: 'u1', grantee_name: 'Robin' },
      { library_id: 'a', grantee_user_id: 'u2', grantee_name: null },
    ]);
    expect(people.map(({ id, name, grants }) => [id, name, grants.size])).toEqual([['u1', 'Robin', 2], ['u2', null, 1]]);
  });
});
