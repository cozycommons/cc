import assert from 'node:assert/strict';
import { createSandboxSim, sandboxToApiState } from '../../commons/web/src/smart-home/sandboxEngine.js';

const api = '/api/smart-home';

/** Pairs a synthetic home and sends one reading, the way projects/home-bridge does. */
export async function seed({ request, userId }) {
  assert.ok(userId, 'Seeded verification needs --role member, contributor or owner');
  assert.equal((await request(`${api}/state`)).status, 200);
  const paired = await request(`${api}/token/rotate`, { method: 'POST' });
  assert.equal(paired.status, 200);
  const { token } = await paired.json();
  const { snapshot } = sandboxToApiState(createSandboxSim());
  const { source_mode, summary, devices, history, events } = snapshot;
  const sent = await request(`${api}/ingest`, {
    method: 'POST', headers: { 'X-Cozy-Bridge-Token': token }, body: { source_mode, summary, devices, history, events },
  });
  assert.equal(sent.status, 200, await sent.text());
}

export async function verify({ driver, request, capture, role, state }) {
  const { page, webmcp } = driver;
  const signedIn = role !== 'public';
  assert.equal(new URL(page.url()).pathname, '/smart-home');
  await page.getByRole('heading', {
    level: 1, name: !signedIn ? 'See your apartment at a glance' : state === 'empty' ? 'Connect your home' : /./,
  }).waitFor();
  if (state === 'seeded') await page.getByText('These readings are simulated.', { exact: false }).waitFor();
  await capture('home-mobile');
  await capture('home-desktop', { viewport: { width: 1440, height: 900 } });
  assert.equal((await request(`${api}/state`)).status, signedIn ? 200 : 401);
  assert.equal((await request(`${api}/ingest`, { method: 'POST', body: {} })).status, 401);

  await driver.goto(signedIn ? '/simulator?mode=live' : '/simulator');
  await page.locator('canvas').first().waitFor();
  if (signedIn) await page.getByText('Live 3D apartment').waitFor();
  assert.equal(new URL(page.url()).pathname, '/smart-home/simulator');
  await webmcp.waitForTools();
  await capture('simulator-desktop');
  await capture('simulator-mobile', { viewport: { width: 390, height: 844 } });
}
