import assert from 'node:assert/strict';

const api = '/api/maple';
const maps = ['Cave of Evil Eye III', 'Line 2 <Area 1>', 'Ant Tunnel II', 'Wild Boar Land', 'Pig Beach'];

/** Creates a token and sends synthetic log lines with it, the way projects/maple-shipper does. */
export async function seed({ request, userId }) {
  assert.ok(userId, 'Seeded verification needs --role member, contributor or owner');
  const created = await request(`${api}/tokens`, { method: 'POST', body: { label: 'laptop' } });
  assert.equal(created.status, 201);
  const { token } = await created.json();
  const runs = Array.from({ length: 14 }, (_, n) => ({
    date: `2026-11-${String(10 + n)}`, map: maps[n % maps.length], level: 30 + n, party: 1 + (n % 3), class: 'Assassin', install: 'synthetic',
    exp: 60_000 + n * 7_300, seconds: 1800 + n * 240, mesos: 40_000 + n * 900, mesos_seconds: 1800 + n * 240,
    ...(n % 4 ? { potion_cost: 9_000 } : {}),
  }));
  const sent = await request(`${api}/ingest/exp-runs`, { method: 'POST', headers: { 'X-Cozy-Bridge-Token': token }, body: { runs } });
  assert.deepEqual((await sent.json()).rejected, []);
}

export async function verify({ driver, request, capture, role, state }) {
  const { page, webmcp } = driver;
  const signedIn = role !== 'public';
  await page.getByRole('heading', {
    name: !signedIn ? 'See your EXP per hour on every map' : state === 'seeded' ? 'Best maps' : 'No runs yet',
  }).waitFor();
  assert.equal((await request(`${api}/runs`)).status, signedIn ? 200 : 401);
  assert.equal((await request(`${api}/ingest/exp-runs`, { method: 'POST', body: {} })).status, 401);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await capture('mobile');
  await capture('desktop', { viewport: { width: 1440, height: 900 } });
  await webmcp.waitForTools();
}
